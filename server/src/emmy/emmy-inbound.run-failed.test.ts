import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

// runFailed is what the gateway plugin overlay-run-watch posts when a hook-path
// turn died in the model chain (23.09. 22:58). Same frozen-config pattern as
// emmy-inbound.routes.test.ts: chdir into a tmp dir, then import dynamically.
let tmpCwd: string;
let originalCwd: string;
let server: Server;
let base: string;
let store: typeof import("./emmy-store.js");
let activity: typeof import("./emmy-activity.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-emmy-run-failed-test-"));
  process.chdir(tmpCwd);
  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.EMMY_INBOUND_TOKEN = "correct-horse-battery-staple";

  const express = (await import("express")).default;
  const { emmyInboundRouter } = await import("./emmy-inbound.routes.js");
  store = await import("./emmy-store.js");
  activity = await import("./emmy-activity.js");
  const app = express();
  app.use(express.json());
  app.use("/api/emmy/inbound", emmyInboundRouter);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/emmy/inbound`;
});

after(async () => {
  server?.close();
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("a reported model-chain failure ends 'arbeitet daran' and lands as a readable notice", async () => {
  const chat = await store.createChat("task", "Steuerbelege");
  activity.markWorking(chat.id);
  assert.equal(activity.isWorking(chat.id), true);

  const res = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, text: "Claude CLI turn output exceeded limit.", runFailed: true }),
  });
  assert.equal(res.status, 201);
  assert.equal(activity.isWorking(chat.id), false);

  const messages = await store.listMessages(chat.id);
  const last = messages[messages.length - 1];
  assert.equal(last.role, "emmy");
  assert.match(last.text, /kleineren Portionen/);
  assert.match(last.text, /output exceeded limit/);
});

test("a failed research turn does not count as the research summary", async () => {
  const chat = await store.createChat("task", "Recherche", { category: "research", categorySource: "manual" } as never);
  await store.updateChat(chat.id, { researchPhase: "deep_research", status: "in_progress" } as never);

  const res = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, text: "All models failed (2): rate_limit", runFailed: true }),
  });
  assert.equal(res.status, 201);
  const after = await store.getChat(chat.id);
  assert.equal(after?.researchPhase, "deep_research");
  assert.equal(after?.status, "in_progress");
  const messages = await store.listMessages(chat.id);
  assert.match(messages[messages.length - 1].text, /am Limit/);
});

test("a background-job note lands in the chat without ending a running turn or starting one", async () => {
  const chat = await store.createChat("task", "Allgemein-Ersatz");
  activity.markWorking(chat.id);

  const res = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chatId: chat.id, text: "Worker fertig.", model: "emmy-hintergrundjob" }),
  });
  assert.equal(res.status, 201);
  assert.equal(((await res.json()) as { background?: boolean }).background, true);
  assert.equal(activity.isWorking(chat.id), true);

  const messages = await store.listMessages(chat.id);
  assert.equal(messages[messages.length - 1].text, "Worker fertig.");
  assert.equal(messages[messages.length - 1].role, "emmy");
});
