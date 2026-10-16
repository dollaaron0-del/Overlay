import { request } from "undici";
import { config } from "../config.js";

/**
 * Agent whose sessions sessionKeyFor() produces keys for (see
 * emmy-turn-message.ts: "agent:main:overlay:<chatId>") — kept in sync with
 * openclaw-chat-completions.ts's own hardcoded AGENT_TARGET "openclaw/main".
 */
const AGENT_ID = "main";
const PAGE_LIMIT = 200;
// Overlay's whole agent:main session count was 68 when this was written
// (2026-10-16) — comfortably one page. Bounded paging is just a safety net
// against that growing past PAGE_LIMIT, not the expected case.
const MAX_PAGES = 3;

/**
 * Whether the Gateway currently has an active/running turn against
 * `sessionKey`. Reads the `sessions_list` tool (POST /tools/invoke), not
 * `session_status` — confirmed against the live Gateway on 2026-10-16 that
 * session_status's statusText carries no busy/idle signal for the queried
 * session's own turn at all (its "active"/"Route context" fields are
 * delivery-routing metadata, not run state). Each sessions_list row's own
 * `status` field ("running" while a turn is in flight, "done"/"failed"/etc.
 * once it settles) is the real signal — also confirmed live: this session's
 * own row read "running" mid-turn and the general chat's read "done" at
 * rest. The RPC-level aggregate `hasActiveRun` field documented for
 * `sessions.list` is not surfaced by this tool.
 *
 * Returns undefined when the Gateway can't be asked at all (no token
 * configured, network/parse failure) — callers must treat that as "unknown
 * right now", never as "not running".
 */
export async function hasActiveGatewayRun(sessionKey: string): Promise<boolean | undefined> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) return undefined;
  try {
    let offset = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await request(new URL("/tools/invoke", config.OPENCLAW_CHAT_COMPLETIONS_URL).toString(), {
        method: "POST",
        headersTimeout: 8_000,
        bodyTimeout: 8_000,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}`,
        },
        body: JSON.stringify({ tool: "sessions_list", args: { agentId: AGENT_ID, limit: PAGE_LIMIT, offset } }),
      });
      if (res.statusCode < 200 || res.statusCode >= 300) return undefined;
      const body = (await res.body.json().catch(() => null)) as {
        ok?: boolean;
        result?: {
          details?: { sessions?: { key?: string; status?: string }[]; hasMore?: boolean; nextOffset?: number };
        };
      } | null;
      if (!body?.ok) return undefined;
      const rows = body.result?.details?.sessions ?? [];
      const row = rows.find((r) => r.key === sessionKey);
      if (row) return row.status === "running";
      if (!body.result?.details?.hasMore) return false;
      offset = body.result?.details?.nextOffset ?? offset + rows.length;
    }
    return false;
  } catch {
    return undefined;
  }
}
