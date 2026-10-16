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
let mod: typeof import("./openclaw-session-control.js");

let respond: (body: { tool: string; sessionKey?: string; args: Record<string, unknown> }) => unknown | string;
let lastRequestBody: { tool: string; sessionKey?: string; args: Record<string, unknown> } | undefined;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-session-control-test-"));
  process.chdir(tmpCwd);

  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      lastRequestBody = parsed;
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

  mod = await import("./openclaw-session-control.js");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(() => {
  respond = () => ({ ok: true, result: {} });
  lastRequestBody = undefined;
});

test("resolves on a successful stop", async () => {
  await mod.abortGatewaySession("agent:main:overlay:general");
  assert.equal(lastRequestBody?.tool, "sessions");
  assert.equal(lastRequestBody?.args.action, "stop");
  assert.equal(lastRequestBody?.args.sessionKey, "agent:main:overlay:general");
  assert.equal(lastRequestBody?.args.clearQueued, true);
});

// The whole point of omitting the top-level sessionKey (see the doc comment
// on abortGatewaySession) is that it must never be sent at all — sending it
// equal to the target would make the Gateway's `sessions` tool treat the
// target as the calling session and refuse the stop.
test("never sends a top-level sessionKey", async () => {
  await mod.abortGatewaySession("agent:main:overlay:general");
  assert.equal(lastRequestBody?.sessionKey, undefined);
});

test("throws with the Gateway's error message when the tool call fails", async () => {
  respond = () => ({ ok: false, error: { message: "Session control requires the session creator or assigned human owner." } });
  await assert.rejects(
    mod.abortGatewaySession("agent:main:overlay:general"),
    /Session control requires the session creator/,
  );
});

test("throws when the HTTP call itself fails", async () => {
  respond = () => "not json";
  await assert.rejects(mod.abortGatewaySession("agent:main:overlay:general"), /sessions\.stop returned/);
});
