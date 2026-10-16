import { request } from "undici";
import { config } from "../config.js";

/**
 * Cancels the Gateway's active turn(s) for `sessionKey` via the `sessions`
 * tool's `stop` action (POST /tools/invoke) — not a WebSocket RPC call.
 * `sessions.abort` itself is a protocol RPC method with no direct HTTP
 * exposure (confirmed against docs/gateway/protocol/rpc-session-control.md
 * and the admin-http-rpc plugin's method allowlist, which doesn't include
 * it), but the `sessions` *tool* wraps it and — like `sessions_list`
 * (openclaw-session-status.ts) and `session_status`
 * (openclaw-chat-completions.ts) — is reachable the same way every other
 * tool call in this file is: a direct /tools/invoke POST, no separate WS
 * client needed.
 *
 * The request deliberately omits the top-level `sessionKey` field (unlike
 * fetchSessionModel's session_status call): that field sets the *calling*
 * session's context for the tool, and the `sessions` tool's `stop` action
 * refuses to target its own calling session ("use stop for another
 * session" — src/agents/tools/sessions-tool.ts, isRequesterSession). Leaving
 * it unset resolves the context to the agent's unrelated main session, so
 * the real target (passed in `args.sessionKey`) is never mistaken for it.
 *
 * `clearQueued: true` (the tool's own default) also drops any follow-up
 * Overlay queued on this session, so a stop really stops everything in
 * flight for this chat, not just the current model call.
 */
export async function abortGatewaySession(sessionKey: string): Promise<void> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) {
    throw new Error("OPENCLAW_GATEWAY_TOKEN ist nicht konfiguriert");
  }
  const res = await request(new URL("/tools/invoke", config.OPENCLAW_CHAT_COMPLETIONS_URL).toString(), {
    method: "POST",
    headersTimeout: 10_000,
    bodyTimeout: 10_000,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}`,
    },
    body: JSON.stringify({
      tool: "sessions",
      args: { action: "stop", sessionKey, clearQueued: true },
    }),
  });
  const body = (await res.body.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
  if (res.statusCode < 200 || res.statusCode >= 300 || !body?.ok) {
    throw new Error(body?.error?.message || `Gateway tools/invoke sessions.stop returned ${res.statusCode}`);
  }
}
