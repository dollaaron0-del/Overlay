import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

// Same frozen-config pattern as the other openclaw-*.test.ts files: chdir
// into a tmp dir, point config at a local mock, import dynamically. Here the
// mock is a tiny WebSocket server speaking just enough of the Gateway
// protocol (connect -> hello-ok, then one more req/res) for
// abortGatewaySession.
let tmpCwd: string;
let originalCwd: string;
let wss: WebSocketServer;
let mod: typeof import("./openclaw-session-control.js");

type ConnectBehavior = "ok" | "reject";
type CallBehavior = "ok" | "reject" | "no-response";
let connectBehavior: ConnectBehavior;
let callBehavior: CallBehavior;
let lastCallParams: unknown;
let receivedConnectAuthToken: string | undefined;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-session-control-test-"));
  process.chdir(tmpCwd);

  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  wss.on("connection", (socket: WebSocket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as { type: string; id: string; method: string; params?: unknown };
      if (frame.method === "connect") {
        receivedConnectAuthToken = (frame.params as { auth?: { token?: string } })?.auth?.token;
        if (connectBehavior === "reject") {
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: "auth rejected" } }));
          return;
        }
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: { type: "hello-ok" } }));
        return;
      }
      if (frame.method === "sessions.abort" || frame.method === "sessions.reset") {
        lastCallParams = frame.params;
        if (callBehavior === "no-response") return;
        if (callBehavior === "reject") {
          socket.send(JSON.stringify({ type: "res", id: frame.id, ok: false, error: { message: "Session not visible" } }));
          return;
        }
        socket.send(JSON.stringify({ type: "res", id: frame.id, ok: true, payload: {} }));
      }
    });
  });
  const { port } = wss.address() as AddressInfo;

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_GATEWAY_TOKEN = "test-gateway-token";
  // Deliberately reused as the WS origin (see gatewayWsUrl(): same host:port,
  // ws:// instead of http://, path replaced with "/").
  process.env.OPENCLAW_CHAT_COMPLETIONS_URL = `http://127.0.0.1:${port}/v1/chat/completions`;

  mod = await import("./openclaw-session-control.js");
});

after(async () => {
  await new Promise<void>((resolve) => wss.close(() => resolve()));
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

beforeEach(() => {
  connectBehavior = "ok";
  callBehavior = "ok";
  lastCallParams = undefined;
  receivedConnectAuthToken = undefined;
});

test("resolves on a successful stop, sending key + clearQueued", async () => {
  await mod.abortGatewaySession("agent:main:overlay:general");
  assert.deepEqual(lastCallParams, { key: "agent:main:overlay:general", clearQueued: true });
});

test("authenticates the connect frame with the shared gateway token", async () => {
  await mod.abortGatewaySession("agent:main:overlay:general");
  assert.equal(receivedConnectAuthToken, "test-gateway-token");
});

test("throws when the connect handshake is rejected", async () => {
  connectBehavior = "reject";
  await assert.rejects(mod.abortGatewaySession("agent:main:overlay:general"), /auth rejected/);
});

test("throws with the Gateway's error message when the RPC call fails", async () => {
  callBehavior = "reject";
  await assert.rejects(mod.abortGatewaySession("agent:main:overlay:general"), /Session not visible/);
});

test("resetGatewaySession resolves on success, sending just the key", async () => {
  await mod.resetGatewaySession("agent:main:overlay:general");
  assert.deepEqual(lastCallParams, { key: "agent:main:overlay:general" });
});

test("resetGatewaySession throws with the Gateway's error message when the RPC call fails", async () => {
  callBehavior = "reject";
  await assert.rejects(mod.resetGatewaySession("agent:main:overlay:general"), /Session not visible/);
});
