import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// Exercises the active Gateway check end-to-end (watchHookTurn -> polls the
// mocked /tools/invoke -> markIdle + stale notice), not just the pure
// hasActiveGatewayRun logic (covered by openclaw-session-status.test.ts).
// Same frozen-config + tmp-dir pattern as emmy-inbound.run-failed.test.ts.
let tmpCwd: string;
let originalCwd: string;
let server: http.Server;
let store: typeof import("./emmy-store.js");
let activity: typeof import("./emmy-activity.js");
let watchdog: typeof import("./emmy-run-watchdog.js");
let turnMessage: typeof import("./emmy-turn-message.js");

/** What the mock Gateway's sessions_list currently reports for every key. */
let activeKeys: Set<string>;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-run-watchdog-test-"));
  process.chdir(tmpCwd);

  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); // just drains the request body
      const sessions = [...activeKeys].map((k) => ({ key: k, status: "running" }));
      const result = { ok: true, result: { content: [], details: { count: sessions.length, sessions, hasMore: false } } };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result));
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

  store = await import("./emmy-store.js");
  activity = await import("./emmy-activity.js");
  watchdog = await import("./emmy-run-watchdog.js");
  turnMessage = await import("./emmy-turn-message.js");
  watchdog.setPollIntervalMsForTests(20);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(() => {
  activeKeys = new Set();
  activity.resetActivityForTests();
});

afterEach(() => {
  watchdog.resetRunWatchdogForTests();
  activity.resetActivityForTests();
});

const waitFor = async (predicate: () => boolean, timeoutMs = 2_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
};

test("confirms a dead hook turn after two consecutive not-running reads and posts the stale notice", async () => {
  const chat = await store.createChat("task", "Steuerbelege");
  activity.markWorking(chat.id);
  // Gateway never reports this session as running at all — the fire-and-
  // return dispatch died somewhere before ever registering.
  watchdog.watchHookTurn(chat.id);

  await waitFor(() => activity.isWorking(chat.id) === false);

  // The watcher clears the activity first and appends the notice right
  // after (an async file write) — reading the messages the instant
  // isWorking flips raced that write and failed about every second run
  // (14.11.2026: 4 of 8). Wait for the notice itself.
  let messages = await store.listMessages(chat.id);
  for (let i = 0; i < 100 && messages.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
    messages = await store.listMessages(chat.id);
  }
  const last = messages[messages.length - 1];
  assert.equal(last.role, "emmy");
  assert.equal(last.text, activity.STALE_NOTICE);
});

test("a turn the Gateway still reports as running is left alone", async () => {
  const chat = await store.createChat("task", "Noch am Laufen");
  activity.markWorking(chat.id);
  activeKeys.add(turnMessage.sessionKeyFor(chat.id));
  watchdog.watchHookTurn(chat.id);

  // Give it several poll cycles to (not) act.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(activity.isWorking(chat.id), true);

  const messages = await store.listMessages(chat.id);
  assert.equal(messages.length, 0, "no notice was posted for a genuinely running turn");
});

test("a confirmed-running turn keeps its own note, category and updatedAt untouched", async () => {
  const chat = await store.createChat("task", "Noch am Laufen, eigene Notiz");
  activity.markWorking(chat.id, "Lese Quelle 12 von 40", undefined, "research");
  const before = activity.listActivities().find((a) => a.chatId === chat.id)!;
  activeKeys.add(turnMessage.sessionKeyFor(chat.id));
  watchdog.watchHookTurn(chat.id);

  await new Promise((resolve) => setTimeout(resolve, 120)); // several poll intervals

  const current = activity.listActivities().find((a) => a.chatId === chat.id)!;
  assert.equal(current.note, "Lese Quelle 12 von 40", "Emmy's own progress note must not be overwritten by the watcher");
  assert.equal(current.updatedAt, before.updatedAt, "a mere 'still listed as running' must not postpone the stale sweep");
});

test("stops itself without double-posting once the chat already went idle through the normal reply path", async () => {
  const chat = await store.createChat("task", "Schon beantwortet");
  activity.markWorking(chat.id);
  watchdog.watchHookTurn(chat.id);
  // The real answer lands (emmy-inbound.routes.ts) before the watcher's
  // first tick fires — simulate that race directly.
  activity.markIdle(chat.id);

  await new Promise((r) => setTimeout(r, 150));

  const messages = await store.listMessages(chat.id);
  assert.equal(messages.length, 0, "the watcher must not append its own notice once the chat is already idle");
});

test("watchHookTurn is a no-op when a watcher for this chat is already running", async () => {
  const chat = await store.createChat("task", "Doppelt gewartet");
  activity.markWorking(chat.id);
  watchdog.watchHookTurn(chat.id);
  watchdog.watchHookTurn(chat.id); // second call must not start a competing interval

  await waitFor(() => activity.isWorking(chat.id) === false);

  // Same race as the first test above: isWorking flips before the notice's
  // async appendMessage resolves, so wait for the notice itself rather than
  // reading messages the instant isWorking goes false.
  let messages = await store.listMessages(chat.id);
  for (let i = 0; i < 100 && messages.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 10));
    messages = await store.listMessages(chat.id);
  }
  // Exactly one notice, not two, proves only one watcher was ever running.
  assert.equal(messages.filter((m) => m.text === activity.STALE_NOTICE).length, 1);
});
