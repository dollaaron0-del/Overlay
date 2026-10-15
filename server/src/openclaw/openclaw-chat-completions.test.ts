import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

// Covers the Gateway-restart recovery helpers used by the general chat
// (emmy.routes.ts): a restart must read as "wait and resend", not as an error.
let tmpCwd: string;
let originalCwd: string;
let server: http.Server;
let healthy = false;
let mod: typeof import("./openclaw-chat-completions.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-chat-completions-test-"));
  process.chdir(tmpCwd);

  server = http.createServer((req, res) => {
    if (req.url === "/health" && healthy) {
      res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"status":"live"}');
    } else {
      res.writeHead(503).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_CHAT_COMPLETIONS_URL = `http://127.0.0.1:${port}/v1/chat/completions`;

  mod = await import("./openclaw-chat-completions.js");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("isGatewayConnectionLoss recognizes restart signatures", () => {
  assert.equal(mod.isGatewayConnectionLoss(new Error("other side closed")), true);
  assert.equal(mod.isGatewayConnectionLoss(new Error("fetch failed")), true);
  assert.equal(mod.isGatewayConnectionLoss(Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } })), true);
});

test("isGatewayConnectionLoss ignores model and limit failures", () => {
  assert.equal(mod.isGatewayConnectionLoss(new Error("You've hit your session limit · resets 1pm")), false);
  assert.equal(mod.isGatewayConnectionLoss(new Error("Gateway chat/completions stream endete ohne Text")), false);
  assert.equal(mod.isGatewayConnectionLoss(new Error("Gateway chat/completions returned 400: bad")), false);
});

test("waitForGatewayHealthy returns once /health comes back", async () => {
  healthy = false;
  setTimeout(() => (healthy = true), 150);
  assert.equal(await mod.waitForGatewayHealthy(3_000, 50), true);
});

test("waitForGatewayHealthy gives up after the timeout", async () => {
  healthy = false;
  assert.equal(await mod.waitForGatewayHealthy(200, 50), false);
});

test("isModelTurnFailure: model-chain failures, not transport or limits", () => {
  assert.equal(mod.isModelTurnFailure(new Error("Claude CLI turn output exceeded limit.")), true);
  assert.equal(
    mod.isModelTurnFailure(new Error("FallbackSummaryError: All models failed (2): a: x (format) | b: y (rate_limit)")),
    true,
  );
  assert.equal(mod.isModelTurnFailure(new Error("other side closed")), false);
  assert.equal(mod.isModelTurnFailure(new Error("Gateway chat/completions stream endete ohne Text")), false);
  assert.equal(mod.isModelTurnFailure(new Error("You've hit your session limit · resets 11pm")), false);
  assert.equal(mod.isModelTurnFailure(new Error("Failed to authenticate. API Error: 401 OAuth access token has been revoked.")), true);
});

test("isAuthError: a broken login, not a quota limit or a transport blip", () => {
  assert.equal(mod.isAuthError(new Error("Failed to authenticate. API Error: 401 OAuth access token has been revoked.")), true);
  assert.equal(mod.isAuthError(new Error("⚠️ Couldn't sign in to the AI service.")), true);
  assert.equal(mod.isAuthError(new Error("You've hit your session limit · resets 11pm")), false);
  assert.equal(mod.isAuthError(new Error("CLI produced no output for 180s and was terminated.")), false);
  assert.equal(mod.isAuthError(undefined), false);
});

test("isAuthError: a bare gateway-wide 401 (wrong/rotated OPENCLAW_GATEWAY_TOKEN) is not a per-Abo login problem", () => {
  assert.equal(mod.isAuthError(new Error("Gateway chat/completions returned 401: Unauthorized")), false);
});
