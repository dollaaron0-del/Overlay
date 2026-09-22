import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// Fake Gateway: /v1/chat/completions answers per requested Abo (or with a
// rate-limit SSE error frame), /tools/invoke reports which model "ran".
let tmpCwd: string;
let originalCwd: string;
let server: http.Server;
const limited = new Set<string>();
let lastRanModel = "";
const received: { model: string; body: string }[] = [];

let turn: typeof import("./general-chat-turn.js");
let abo: typeof import("./abo-state.js");
let store: typeof import("./emmy-store.js");
let limitState: typeof import("./claude-limit-state.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-general-turn-test-"));
  process.chdir(tmpCwd);

  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url === "/v1/chat/completions") {
        const model = String(req.headers["x-openclaw-model"] ?? "");
        received.push({ model, body: raw });
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (limited.has(model)) {
          res.write(`data: ${JSON.stringify({ error: { message: "You've hit your session limit · resets 1pm (Europe/Berlin)", type: "rate_limit_error" } })}\n\n`);
        } else {
          lastRanModel = model;
          res.write(`data: ${JSON.stringify({ model: "openclaw/main", choices: [{ delta: { content: `Antwort von ${model}` } }] })}\n\n`);
        }
        res.end("data: [DONE]\n\n");
        return;
      }
      if (req.url === "/tools/invoke") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, details: { statusText: `🧠 Model: ${lastRanModel}\n🔄 Fallbacks: x` } }));
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_CHAT_COMPLETIONS_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  process.env.OPENCLAW_GATEWAY_TOKEN = "test-token";

  turn = await import("./general-chat-turn.js");
  abo = await import("./abo-state.js");
  store = await import("./emmy-store.js");
  limitState = await import("./claude-limit-state.js");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(async () => {
  limited.clear();
  received.length = 0;
  // Expire any Abo limits a previous test recorded.
  await abo.markAboLimited(1, Date.now() - 1, null);
  await abo.markAboLimited(2, Date.now() - 1, null);
});

async function runTurn(text: string) {
  const history = await store.listMessages("general");
  await store.appendMessage("general", "me", text);
  return turn.runGeneralChatTurn({
    chatId: "general",
    chatTitle: "Allgemein",
    sessionKey: "agent:main:overlay:general",
    message: text,
    history,
  });
}

test("preferred Abo answers and is recorded on the reply", async () => {
  const result = await runTurn("hallo");
  assert.equal(result.abo, 1);
  assert.equal(result.reply?.model, "anthropic/claude-sonnet-5");
  assert.equal(result.reply?.aboNote, undefined);
});

test("limit on Abo 1 → Abo 2 takes over, visibly, with the missed conversation", async () => {
  limited.add("anthropic/claude-sonnet-5");
  const result = await runTurn("zweite Frage");
  assert.equal(result.abo, 2);
  assert.match(result.reply?.aboNote ?? "", /Abo 2 hat übernommen — Abo 1 ist am Limit/);
  assert.equal(received.length, 2);
  // Abo 2 never saw the first exchange — it must be handed over.
  assert.match(received[1].body, /Verlauf, der dir evtl\. fehlt/);
  assert.match(received[1].body, /hallo/);
  assert.ok(await abo.getAboLimit(1), "Abo 1 is remembered as limited");
});

test("a known-limited Abo is skipped without another request", async () => {
  await abo.markAboLimited(1, Date.now() + 60_000, "resets 1pm");
  await runTurn("dritte Frage");
  assert.deepEqual(received.map((r) => r.model), ["claude-cli2/claude-sonnet-5"]);
});

test("back on Abo 1: it gets what Abo 2 answered meanwhile", async () => {
  const result = await runTurn("vierte Frage");
  assert.equal(result.abo, 1);
  assert.match(result.reply?.aboNote ?? "", /Abo 1 hat übernommen/);
  assert.match(received[0].body, /Antwort von claude-cli2/);
});

test("both Abos limited → BothAbosLimitedError and the shared limit flag", async () => {
  limited.add("anthropic/claude-sonnet-5");
  limited.add("claude-cli2/claude-sonnet-5");
  await assert.rejects(runTurn("fünfte Frage"), (err: unknown) => err instanceof turn.BothAbosLimitedError);
  assert.equal((await limitState.getClaudeLimit()).limited, true);
  await limitState.clearClaudeLimit();
});

test("expiryFromHint reads Claude's '1pm' style reset time", () => {
  // Pick a full hour 2-3h ahead so it stays inside the 8h cap at any time of day.
  const target = new Date(Date.now() + 3 * 3_600_000);
  const h24 = target.getHours();
  const hint = `resets ${h24 % 12 === 0 ? 12 : h24 % 12}${h24 < 12 ? "am" : "pm"} (Europe/Berlin)`;
  const t = new Date(limitState.expiryFromHint(hint));
  assert.equal(t.getHours(), h24);
  assert.equal(t.getMinutes(), 1); // +1 min safety margin
});
