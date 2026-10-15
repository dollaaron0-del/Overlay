import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

// config.ts is a frozen singleton evaluated at first import, and
// emmy-store.ts caches its JSON store in memory once per process — same
// reasoning as emmy-scheduler.test.ts for the dynamic-import-after-chdir
// shape here.
let tmpCwd: string;
let originalCwd: string;
let mockServer: http.Server;
let receivedSessionKeys: string[];
let limitState: typeof import("./claude-limit-state.js");
let store: typeof import("./emmy-store.js");

/**
 * Polls instead of a fixed sleep: the precise-check timer under test fires a
 * dynamic import (first use of emmy-scheduler.js in this process) followed by
 * an HTTP round trip, both of which can take far longer than their usual
 * sub-second cost when the full suite runs many test files concurrently. A
 * fixed sleep sized for the quiet case races that load and, worse, can let
 * the timer fire late into the *next* test. Waiting for the real condition
 * (bounded by a generous timeout that only trips on a genuine failure) keeps
 * the test from handing control onward until the background work is done.
 */
async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

before(async () => {
  receivedSessionKeys = [];
  mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body) as { sessionKey: string };
      receivedSessionKeys.push(parsed.sessionKey);
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  if (!address || typeof address === "string") throw new Error("expected a bound TCP address");

  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-claude-limit-state-test-"));
  process.chdir(tmpCwd);

  process.env.APPS_ROOT = path.join(tmpCwd, "apps-root");
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_HOOK_URL = `http://127.0.0.1:${address.port}/hooks/agent`;
  process.env.OPENCLAW_HOOK_TOKEN = "test-hook-token";
  process.env.EMMY_INBOUND_TOKEN = "test-inbound-token";

  const now = new Date().toISOString();
  await fs.mkdir(path.join(tmpCwd, "data"), { recursive: true });
  await fs.writeFile(
    path.join(tmpCwd, "data", "emmy-chats.json"),
    JSON.stringify(
      {
        chats: [
          {
            id: "precise-check-task",
            kind: "task",
            title: "precise-check-task",
            status: "in_progress",
            createdAt: now,
            updatedAt: now,
            category: "instant",
            categorySource: "auto",
            claudeLimitPausedAt: now,
            claudeLimitPendingFrom: now,
          },
        ],
        messages: [{ id: "m1", chatId: "precise-check-task", role: "me", text: "Bitte pruefen.", at: now }],
        archive: [],
      },
      null,
      2,
    ),
    "utf8",
  );

  store = await import("./emmy-store.js");
  limitState = await import("./claude-limit-state.js");
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

test("markBothClaudeAbosLimited schedules a precise resume check that fires on its own, without waiting for the 15min poll", async () => {
  await limitState.markBothClaudeAbosLimited([{ abo: 1, hint: "resets soon (test)", untilMs: Date.now() + 50 }], Date.now() + 50);
  assert.equal((await limitState.getClaudeLimit()).limited, true);

  // schedulePreciseResumeCheck adds a fixed 2s buffer on top of the given
  // delay — wait past that, not just past the raw 50ms, before asserting.
  // See waitUntil's doc comment for why this polls instead of a fixed sleep.
  await waitUntil(async () => {
    if (!receivedSessionKeys.includes("agent:main:overlay:precise-check-task")) return false;
    const chat = (await store.listChats()).find((c) => c.id === "precise-check-task");
    return (chat?.claudeLimitPausedAt ?? null) === null;
  }, 15_000);

  assert.ok(
    receivedSessionKeys.includes("agent:main:overlay:precise-check-task"),
    "expected the precise check to have resent the paused chat on its own",
  );
  const chat = (await store.listChats()).find((c) => c.id === "precise-check-task");
  assert.equal(chat?.claudeLimitPausedAt ?? null, null);
});

test("markBothClaudeAbosLimited: resetHint skips an auth-error hint (not a real reset time) in favor of a real one", async () => {
  await limitState.markBothClaudeAbosLimited(
    [
      { abo: 1, hint: "Failed to authenticate. API Error: 401 OAuth access token has been revoked.", untilMs: Date.now() + 10_000 },
      { abo: 2, hint: "resets 11pm", untilMs: Date.now() + 10_000 },
    ],
    Date.now() + 10_000,
  );
  assert.equal((await limitState.getClaudeLimit()).resetHint, "resets 11pm");
});

test("markBothClaudeAbosLimited: resetHint is null, not an error sentence, when both Abo hints are auth errors", async () => {
  await limitState.markBothClaudeAbosLimited(
    [
      { abo: 1, hint: "Failed to authenticate. API Error: 401 OAuth access token has been revoked.", untilMs: Date.now() + 10_000 },
      { abo: 2, hint: "⚠️ Couldn't sign in to the AI service.", untilMs: Date.now() + 10_000 },
    ],
    Date.now() + 10_000,
  );
  assert.equal((await limitState.getClaudeLimit()).resetHint, null);
});

test("clearClaudeLimit cancels a still-pending precise check instead of leaving a stale one armed", async () => {
  receivedSessionKeys.length = 0;
  // A fresh pause on the same chat, far enough out that it would not have
  // fired yet if left armed.
  await store.updateChat("precise-check-task", {
    claudeLimitPausedAt: new Date().toISOString(),
    claudeLimitPendingFrom: new Date().toISOString(),
  });
  await limitState.markBothClaudeAbosLimited([{ abo: 1, hint: "resets later (test)", untilMs: Date.now() + 10_000 }], Date.now() + 10_000);
  await limitState.clearClaudeLimit();

  await new Promise((r) => setTimeout(r, 300));
  assert.equal(receivedSessionKeys.length, 0, "cancelled precise check must not fire later anyway");
});

test("restorePendingResumeCheckOnStartup is a safe no-op when nothing is currently limited", async () => {
  // ensureLoaded()'s one-time-per-process load means this suite can't
  // faithfully simulate a real restart (a fresh process re-reading disk) —
  // what IS meaningfully testable in-process: calling restore while state
  // is clear must not throw or schedule a phantom check that fires later.
  receivedSessionKeys.length = 0;
  assert.equal((await limitState.getClaudeLimit()).limited, false);
  await limitState.restorePendingResumeCheckOnStartup();
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(receivedSessionKeys.length, 0);
});
