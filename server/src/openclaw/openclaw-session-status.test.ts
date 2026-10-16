import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// Same frozen-config pattern as openclaw-chat-completions.test.ts: chdir into
// a tmp dir, point OPENCLAW_CHAT_COMPLETIONS_URL at a local mock of the
// Gateway's /tools/invoke, import dynamically.
let tmpCwd: string;
let originalCwd: string;
let server: http.Server;
let mod: typeof import("./openclaw-session-status.js");

// Set by each test to control what the mock Gateway answers. A string
// result is written raw (unparseable-JSON case); anything else is
// JSON.stringify'd.
let respond: (body: { tool: string; args: Record<string, unknown> }) => unknown | string;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-session-status-test-"));
  process.chdir(tmpCwd);

  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      const result = respond(parsed);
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

  mod = await import("./openclaw-session-status.js");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(() => {
  respond = () => ({ ok: false });
});

function sessionsPage(sessions: { key: string; status: string }[], hasMore = false) {
  return { ok: true, result: { content: [], details: { count: sessions.length, sessions, hasMore } } };
}

test("true when the session's own row reads status running", async () => {
  respond = () => sessionsPage([{ key: "agent:main:overlay:general", status: "running" }]);
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), true);
});

test("false when the session's own row has already settled", async () => {
  respond = () => sessionsPage([{ key: "agent:main:overlay:general", status: "done" }]);
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), false);
});

test("false when the session isn't in the (complete) list at all", async () => {
  respond = () => sessionsPage([{ key: "agent:main:overlay:other-chat", status: "running" }], false);
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), false);
});

test("follows hasMore/nextOffset pagination to find a later page's row", async () => {
  let calls = 0;
  respond = (body) => {
    calls++;
    const offset = (body.args.offset as number) ?? 0;
    if (offset === 0) {
      return { ok: true, result: { content: [], details: { count: 1, sessions: [{ key: "agent:main:overlay:x", status: "done" }], hasMore: true, nextOffset: 200 } } };
    }
    return sessionsPage([{ key: "agent:main:overlay:general", status: "running" }], false);
  };
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), true);
  assert.equal(calls, 2);
});

test("undefined when the Gateway responds with ok:false", async () => {
  respond = () => ({ ok: false, error: { type: "internal", message: "nope" } });
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), undefined);
});

test("undefined when the Gateway's response body isn't valid JSON", async () => {
  respond = () => "not json";
  assert.equal(await mod.hasActiveGatewayRun("agent:main:overlay:general"), undefined);
});
