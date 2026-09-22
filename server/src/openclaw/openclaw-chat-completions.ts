import { Agent, request } from "undici";
import { config } from "../config.js";

/**
 * Feature-flagged alternative to openclaw-webhook.ts's sendEmmyHookTurn, for
 * the interactive general chat only (see emmy.routes.ts). Unlike the hooks
 * path — which fires an isolated agent turn and gets the reply back later via
 * a separate callback to /api/emmy/inbound — this POSTs to the Gateway's
 * OpenAI-compatible /v1/chat/completions with stream:true and waits on the
 * SAME request for the full reply. No cold CLI start per message: OpenClaw
 * keeps the session behind `sessionKey` warm across calls.
 *
 * The Gateway's `model` field is an **agent target**, not a provider model id
 * (docs/gateway/openai-http-api.md, "Agent-first model contract"). Passing
 * e.g. "anthropic/claude-sonnet-5" there fails with
 * `400 Invalid model. Use openclaw or openclaw/<agentId>` — which is exactly
 * what happened between 2026-09-15 and 2026-09-16, when every general-chat
 * message paid for a failed completions call before falling back to hooks.
 * The backend model override belongs in the `x-openclaw-model` header instead.
 *
 * Requires gateway.http.endpoints.chatCompletions.enabled:true on the
 * Gateway and OPENCLAW_GATEWAY_TOKEN set to the Gateway's shared auth secret
 * (not the narrower hooks.token — this endpoint doesn't support scoping
 * shared-secret auth down further). See
 * tasks/overlay-chat-completions-migration/PLAN.md for the tradeoff.
 */

// Node's default undici dispatcher kills a connection after 5 minutes of no
// activity on either headers or body. A real Emmy turn (tool use, research)
// can run far longer than that with no bytes on the wire in between —
// disable both timeouts on a dedicated dispatcher instead of the global one,
// so this doesn't affect any other outbound fetch in the process.
const longRunningDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

/**
 * Agent target for the `model` field. Hardcoded to `main` on purpose: it has
 * to match the agent the session keys are built for — see sessionKeyFor(),
 * which produces `agent:main:overlay:<chatId>`. Change both together.
 */
const AGENT_TARGET = "openclaw/main";

/**
 * True for values the Gateway echoes back in the response's `model` field,
 * which is the agent target we sent, not the LLM that actually answered.
 * The endpoint reports no backend model anywhere (checked: no response header
 * either), so the honest answer downstream is "unknown" rather than
 * "openclaw/main" — feeding that to noteAnsweredModel() would read as
 * "asked Claude, got something else" and falsely flag a Claude limit.
 */
function isAgentTarget(id: string): boolean {
  return id === "openclaw" || id.startsWith("openclaw/") || id.startsWith("openclaw:") || id.startsWith("agent:");
}

export class ChatCompletionsError extends Error {}

interface ChatCompletionsResult {
  /** Full assistant reply, concatenated from streamed deltas. */
  text: string;
  /**
   * Backend model that served the turn, or undefined when the Gateway only
   * reported the agent target (the normal case today — see isAgentTarget).
   */
  model: string | undefined;
}

/**
 * Sends one user message on `sessionKey` and waits for the complete reply.
 * `stream:true` is used even though we buffer the whole thing here (not yet
 * piped live to the browser via emmy.ws.ts — see PLAN.md phase 2 "bonus")
 * because a non-streaming request would need its own, much longer, fixed
 * response timeout; streaming lets the connection just stay open exactly as
 * long as the model keeps producing tokens.
 */
export async function sendEmmyChatCompletionsTurn(
  sessionKey: string,
  message: string,
  model?: string,
): Promise<ChatCompletionsResult> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) {
    throw new ChatCompletionsError("OPENCLAW_GATEWAY_TOKEN ist nicht konfiguriert");
  }
  const response = await request(config.OPENCLAW_CHAT_COMPLETIONS_URL, {
    method: "POST",
    dispatcher: longRunningDispatcher,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}`,
      "x-openclaw-session-key": sessionKey,
      // Backend model override; omitted entirely means "agent's configured model".
      ...(model ? { "x-openclaw-model": model } : {}),
    },
    body: JSON.stringify({
      model: AGENT_TARGET,
      stream: true,
      messages: [{ role: "user", content: message }],
    }),
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    const body = await response.body.text().catch(() => "");
    throw new ChatCompletionsError(`Gateway chat/completions returned ${response.statusCode}: ${body.slice(0, 300)}`);
  }

  let text = "";
  let servedModel: string | undefined;
  let buffer = "";
  for await (const chunk of response.body) {
    buffer += chunk.toString("utf8");
    let newlineIndex: number;
    // SSE frames are separated by a blank line; each `data: ` line carries
    // one JSON chunk (or the literal "[DONE]" sentinel).
    while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      const chunkObj = parsed as { model?: string; choices?: { delta?: { content?: string } }[] };
      if (chunkObj.model && !isAgentTarget(chunkObj.model)) servedModel = chunkObj.model;
      const delta = chunkObj.choices?.[0]?.delta?.content;
      if (typeof delta === "string") text += delta;
    }
  }

  if (!text) {
    throw new ChatCompletionsError("Gateway chat/completions stream endete ohne Text");
  }
  return { text, model: servedModel };
}

/**
 * True when `err` means the Gateway process itself went away mid-turn or
 * wasn't listening yet — the signature of a Gateway restart, not of a model
 * or limit problem. Seen on 2026-09-20 and 2026-09-22: a restart triggered
 * from another session cut the running stream ("other side closed"), and the
 * immediate hooks fallback then hit the still-down Gateway ("fetch failed"),
 * so Aaron got an error for a message that only needed ~10s of patience.
 */
export function isGatewayConnectionLoss(err: unknown): boolean {
  const e = err as { message?: string; code?: string; cause?: { code?: string; message?: string } } | undefined;
  const text = `${e?.message ?? ""} ${e?.code ?? ""} ${e?.cause?.code ?? ""} ${e?.cause?.message ?? ""}`;
  return /other side closed|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|UND_ERR_SOCKET/i.test(text);
}

/**
 * Polls the Gateway's /health until it answers ok or `timeoutMs` runs out.
 * A normal restart is back within ~10s; the default leaves room for a slow
 * one (20.09.: SIGTERM took 30s before systemd killed the old process).
 */
export async function waitForGatewayHealthy(timeoutMs = 120_000, intervalMs = 2_000): Promise<boolean> {
  const healthUrl = new URL("/health", config.OPENCLAW_CHAT_COMPLETIONS_URL).toString();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await request(healthUrl, { method: "GET", headersTimeout: 3_000, bodyTimeout: 3_000 });
      const body = (await res.body.json().catch(() => null)) as { ok?: boolean } | null;
      if (res.statusCode === 200 && body?.ok) return true;
    } catch {
      // still down — keep polling
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return false;
}
