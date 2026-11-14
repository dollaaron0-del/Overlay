import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// Same frozen-config pattern as openclaw-session-status.test.ts.
let tmpCwd: string;
let originalCwd: string;
let server: http.Server;
let mod: typeof import("./openclaw-session-pulse.js");
let respond: (body: { tool: string; args: Record<string, unknown> }) => unknown | string;
let lastRequest: { tool: string; args: Record<string, unknown> } | undefined;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-session-pulse-test-"));
  process.chdir(tmpCwd);
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      lastRequest = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const result = respond(lastRequest!);
      res.writeHead(200, { "content-type": "application/json" }).end(typeof result === "string" ? result : JSON.stringify(result));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_GATEWAY_TOKEN = "test-gateway-token";
  process.env.OPENCLAW_CHAT_COMPLETIONS_URL = `http://127.0.0.1:${port}/v1/chat/completions`;
  mod = await import("./openclaw-session-pulse.js");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(() => {
  respond = () => ({ ok: false });
  lastRequest = undefined;
});

const T0 = 1_794_654_000_000;

// Shapes copied from the live Gateway (2026-11-14, provider "claude-cli").
function toolMessage(at: number, id: string, name: string, args: unknown, withResult: boolean) {
  const content: unknown[] = [{ type: "toolcall", id, name, caller: { type: "direct" }, arguments: args }];
  if (withResult) content.push({ type: "tool_result", tool_use_id: id, name, content: [{ type: "text", text: "ok" }] });
  return { role: "assistant", provider: "claude-cli", api: "anthropic-messages", timestamp: at, content };
}

test("the newest tool call without a result is the step that is running right now", () => {
  const steps = mod.stepsFromHistory(
    [
      toolMessage(T0 + 1_000, "a", "mcp__openclaw__exec", { command: "ls", title: "Dateien ansehen" }, true),
      toolMessage(T0 + 9_000, "b", "mcp__openclaw__exec", { command: "npm run build", title: "Overlay bauen" }, false),
    ],
    T0,
  );
  assert.equal(steps.length, 2);
  assert.deepEqual(
    steps.map((s) => [s.label, s.running]),
    [
      ["Befehl: Dateien ansehen", false],
      ["Befehl: Overlay bauen", true],
    ],
  );
  assert.equal(steps[1].at, T0 + 9_000);
});

test("entries from before this turn started are ignored", () => {
  const steps = mod.stepsFromHistory(
    [toolMessage(T0 - 60_000, "old", "Read", { file_path: "/x/alt.ts" }, true), toolMessage(T0 + 500, "new", "Read", { file_path: "/x/neu.ts" }, true)],
    T0,
  );
  assert.deepEqual(steps.map((s) => s.label), ["liest neu.ts"]);
});

test("an older call whose result never showed up is not reported as still running once something came after it", () => {
  const steps = mod.stepsFromHistory(
    [toolMessage(T0 + 1_000, "a", "Grep", {}, false), toolMessage(T0 + 2_000, "b", "Edit", { file_path: "/x/y.ts" }, true)],
    T0,
  );
  assert.deepEqual(steps.map((s) => s.running), [false, false]);
});

test("a progress message counts as a sign of life but not as a work step", () => {
  const steps = mod.stepsFromHistory(
    [{ role: "assistant", provider: "openclaw", timestamp: T0 + 3_000, content: [{ type: "text", text: "Zwischenstand: …" }] }],
    T0,
  );
  assert.equal(steps.length, 1);
  assert.equal(steps[0].isTool, false);
  assert.equal(steps[0].label, "hat einen Zwischenstand geschickt");
});

test("user messages and Abo 2's text-only final replies before the turn produce no steps", () => {
  const steps = mod.stepsFromHistory(
    [
      { role: "user", timestamp: T0 + 100, content: "mach weiter" },
      { role: "assistant", provider: "claude-cli2", timestamp: T0 - 5_000, content: [{ type: "text", text: "fertig" }] },
    ],
    T0,
  );
  assert.deepEqual(steps, []);
});

test("labels never expose a raw command, and survive arguments truncated into unparseable JSON", () => {
  assert.equal(mod.describeToolCall("mcp__openclaw__exec", { command: "curl -H 'authorization: Bearer geheim' …" }), "führt einen Befehl aus");
  assert.equal(
    mod.describeToolCall("mcp__openclaw__exec", '{"title": "Zustand prüfen", "command": "cd /opt && very long comma'),
    "Befehl: Zustand prüfen",
  );
  assert.equal(mod.describeToolCall("mcp__openclaw__web_search", { query: "nvidia xid 31" }), "sucht im Web: nvidia xid 31");
  assert.equal(mod.describeToolCall("SomethingNew", {}), "Werkzeug: SomethingNew");
});

test("fetchSessionSteps asks for the newest entries including tools and parses them", async () => {
  respond = () => ({
    ok: true,
    result: { details: { messages: [toolMessage(T0 + 4_000, "a", "mcp__openclaw__browser", {}, false)] } },
  });
  const steps = await mod.fetchSessionSteps("agent:main:overlay:general", T0);
  assert.equal(lastRequest?.tool, "sessions_history");
  assert.equal(lastRequest?.args.sessionKey, "agent:main:overlay:general");
  assert.equal(lastRequest?.args.includeTools, true);
  assert.deepEqual(steps?.map((s) => [s.label, s.running]), [["steuert den Browser", true]]);
});

test("a Gateway that can't be asked reads as unknown (undefined), never as 'no steps'", async () => {
  respond = () => "not json";
  assert.equal(await mod.fetchSessionSteps("agent:main:overlay:general", T0), undefined);
  respond = () => ({ ok: false });
  assert.equal(await mod.fetchSessionSteps("agent:main:overlay:general", T0), undefined);
});
