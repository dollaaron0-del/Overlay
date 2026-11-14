import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { config } from "../config.js";

/**
 * Cancels the Gateway's active turn(s) for `sessionKey` via the `sessions.abort`
 * protocol RPC method, over a one-shot WebSocket connection — not /tools/invoke.
 *
 * Tried /tools/invoke with the `sessions` tool's `stop` action first (same
 * surface openclaw-session-status.ts already uses for sessions_list): it
 * exists and takes exactly this shape, but its handler
 * (captureSessionStopCaller in openclaw's sessions-tool-control.ts) requires
 * an "admitted in-process Gateway caller" — i.e. the tool call has to come
 * from inside a live agent turn actually running in that Gateway process.
 * A bare HTTP /tools/invoke POST doesn't originate one, so every attempt
 * failed with "Session stop requires its admitted in-process Gateway caller"
 * (confirmed live, 2026-10-16), regardless of auth. The underlying
 * `sessions.abort` RPC method has no such restriction — it's the same call
 * the Control UI's own Stop button makes
 * (docs/web/control-ui/chat.md) — so this talks to it directly.
 *
 * Auth: `client.mode: "backend"` + `client.id: "gateway-client"` on a direct
 * loopback connection is documented (docs/gateway/protocol/handshake.md,
 * "Trusted local backend clients") to accept the shared gateway token without
 * device pairing — no device identity/signing needed, unlike a normal
 * operator client.
 */

const CONNECT_TIMEOUT_MS = 8_000;
const RPC_TIMEOUT_MS = 10_000;

function gatewayWsUrl(): string {
  const url = new URL(config.OPENCLAW_CHAT_COMPLETIONS_URL);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

interface GatewayResponseFrame {
  type: string;
  id?: string;
  ok?: boolean;
  payload?: unknown;
  error?: { code?: string; message?: string };
}

/** One-shot connect + single RPC call + disconnect; not a kept-open client. */
function callGatewayRpc(method: string, params: unknown): Promise<unknown> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) {
    return Promise.reject(new Error("OPENCLAW_GATEWAY_TOKEN ist nicht konfiguriert"));
  }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(gatewayWsUrl());
    const connectId = randomUUID();
    const callId = randomUUID();
    let settled = false;

    const timer = setTimeout(
      () => fail(new Error(`Gateway WS RPC timed out (${method})`)),
      CONNECT_TIMEOUT_MS + RPC_TIMEOUT_MS,
    );

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      reject(err);
    }
    function succeed(result: unknown): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(result);
    }

    ws.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    ws.on("close", () => fail(new Error("Gateway WS connection closed before the RPC call completed")));
    ws.on("open", () => {
      ws.send(
        JSON.stringify({
          type: "req",
          id: connectId,
          method: "connect",
          params: {
            minProtocol: 4,
            maxProtocol: 4,
            client: { id: "gateway-client", version: "1.0.0", platform: "linux", mode: "backend" },
            role: "operator",
            // 14.11.: sessions.abort works fine on operator.write alone, but
            // sessions.reset rejects it outright -- errorCode=FORBIDDEN
            // "missing scope: operator.admin" (confirmed live against the
            // running Gateway). resetGatewaySession's try/catch in
            // emmy-conversation-reset.ts swallowed this silently, so every
            // /neu since the sessions.reset fix shipped (12.11.) looked
            // like it worked (Overlay's own archive+digest did) while the
            // actual Gateway-side session reset kept failing -- the real
            // root cause behind agent:main:overlay:general growing past
            // 500k/1M tokens and hanging for minutes at a time. See
            // memory/overlay-reset-gateway-session-fires-spurious-turn.md.
            scopes: ["operator.write", "operator.admin"],
            caps: [],
            commands: [],
            permissions: {},
            auth: { token: config.OPENCLAW_GATEWAY_TOKEN },
          },
        }),
      );
    });
    ws.on("message", (raw) => {
      let frame: GatewayResponseFrame;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      // Ignore everything that isn't a response to one of our two requests —
      // notably the unsolicited pre-connect `connect.challenge` event, which
      // this plain shared-token auth (no device signature) never needs.
      if (frame.type !== "res") return;
      if (frame.id === connectId) {
        if (!frame.ok) {
          fail(new Error(frame.error?.message || "Gateway connect handshake fehlgeschlagen"));
          return;
        }
        ws.send(JSON.stringify({ type: "req", id: callId, method, params }));
        return;
      }
      if (frame.id === callId) {
        if (!frame.ok) {
          fail(new Error(frame.error?.message || `Gateway RPC ${method} fehlgeschlagen`));
          return;
        }
        succeed(frame.payload);
      }
    });
  });
}

export async function abortGatewaySession(sessionKey: string): Promise<void> {
  await callGatewayRpc("sessions.abort", { key: sessionKey, clearQueued: true });
}

/**
 * Resets the session behind `sessionKey` in place via the `sessions.reset`
 * protocol RPC (same one-shot WS connection as abortGatewaySession above) —
 * this is the actual Gateway-side session-maintenance call (reads/writes the
 * session row itself), not a fire-and-return agent turn. Replaces an earlier
 * attempt that sent a literal "/new" through sendEmmyHookTurn: that just ran
 * a normal isolated agent turn with "/new" as its prompt (in a fresh
 * agent:main:cron:<uuid> session, never touching sessionKey at all), wasting
 * a full model call on every real reset without resetting anything. See
 * memory/overlay-reset-gateway-session-fires-spurious-turn.md.
 */
export async function resetGatewaySession(sessionKey: string): Promise<void> {
  await callGatewayRpc("sessions.reset", { key: sessionKey });
}
