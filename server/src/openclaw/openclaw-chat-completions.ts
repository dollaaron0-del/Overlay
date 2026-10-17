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

export class ChatCompletionsError extends Error {
  /**
   * OpenAI-style error type the Gateway put in an SSE `error` frame, e.g.
   * "rate_limit_error" when the requested subscription is at its limit
   * (openclaw dist: openai-compat-errors ERROR_TYPE_BY_REASON). Undefined for
   * transport/HTTP-level failures.
   */
  constructor(
    message: string,
    readonly type?: string,
  ) {
    super(message);
  }
}

/** True for the Gateway's "this subscription is at its limit" answer. */
export function isRateLimitError(err: unknown): boolean {
  if (err instanceof ChatCompletionsError && err.type === "rate_limit_error") return true;
  return /session limit|usage limit|rate.?limit|hit your limit/i.test((err as Error | undefined)?.message ?? "");
}

/**
 * True when the CLI process behind one specific Abo produced no output at
 * all and the Gateway's watchdog killed it — e.g. "CLI produced no output
 * for 180s and was terminated." Unlike isModelTurnFailure's cases, this is
 * backend/process-specific, not turn-specific: the other Abo runs as an
 * independent `claude` process, so it's very likely unaffected and worth
 * trying. The Gateway's own fallback chain does NOT hop to the other Abo for
 * this failure reason (a `reason=timeout` classification is currently a dead
 * end there), so Overlay has to do it — see general-chat-turn.ts's retry loop
 * and memory/claude-abo-fallback-diagnose.md (2026-09-30 stall, 10:33–10:36).
 */
export function isBackendTimeoutError(err: unknown): boolean {
  return /produced no output for \d+s and was terminated/i.test((err as Error | undefined)?.message ?? "");
}

/**
 * True when the Abo's own Claude login is broken outright (revoked/expired
 * OAuth token) rather than just out of quota. Not something that clears
 * itself on a timer, but the other Abo is a fully independent account/
 * process, so — same as isBackendTimeoutError — it's still worth trying
 * immediately rather than failing the whole turn on this one Abo (2026-10-14:
 * Abo 1's token was revoked mid-day; without this check that aborted the
 * general-chat turn before Abo 2 — still healthy — ever got a chance, and
 * the chat just sat on "arbeitet daran…" until the stale-sweep notice ~15-60
 * minutes later instead of failing over in seconds like the CLI does).
 */
export function isAuthError(err: unknown): boolean {
  return /oauth access token has been revoked|401|authentication_error|couldn't sign in|failed to authenticate/i.test(
    (err as Error | undefined)?.message ?? "",
  );
}

/**
 * True when the Gateway actually ran the model chain and it failed on the
 * turn itself (output cap, context overflow, whole chain down) — as opposed
 * to the transport breaking. Resending the same turn over the hooks path
 * fails the same way, but there it fails asynchronously: the hooks endpoint
 * only acknowledges, no reply ever comes back, and the chat sits on
 * "arbeitet daran…" until the stale sweep (23.09., 22:58: "Claude CLI turn
 * output exceeded limit." → hooks retry → silent hang). So these must be
 * shown in the chat instead of retried.
 */
export function isModelTurnFailure(err: unknown): boolean {
  return /output exceeded limit|all models failed|FallbackSummaryError|context.?(length|window|overflow)|prompt is too long|too many tokens|oauth access token has been revoked|couldn't sign in|failed to authenticate/i.test(
    (err as Error | undefined)?.message ?? "",
  );
}

/**
 * Chat notice for a turn that died in the model chain — shared by the
 * completions path (emmy.routes.ts) and failures the gateway plugin
 * overlay-run-watch reports back for hook-path turns (emmy-inbound.routes.ts).
 */
export function modelFailureNote(reason: string): string {
  if (/output exceeded limit/i.test(reason)) {
    return `Deine Nachricht ist gespeichert, aber der Turn ist abgebrochen: Die Antwort des Modells wurde zu groß (meist viele Bilder/Anhänge auf einmal). Schick die Anhänge am besten in kleineren Portionen.\n\n(Technisch: ${reason})`;
  }
  if (/rate.?limit|session limit|usage limit|hit your .*limit/i.test(reason)) {
    return `Deine Nachricht ist gespeichert, aber der Turn ist abgebrochen: Beide Claude-Abos waren gerade am Limit. Schreib nochmal, sobald eins wieder frei ist.\n\n(Technisch: ${reason})`;
  }
  if (/oauth access token has been revoked|couldn't sign in|failed to authenticate/i.test(reason)) {
    return `Deine Nachricht ist gespeichert, aber der Turn ist abgebrochen: Die Anmeldung bei Claude ist ungültig/abgelaufen, nicht nur ausgelastet. Neu einloggen (\`openclaw models auth login\`), dann nochmal schreiben.\n\n(Technisch: ${reason})`;
  }
  return `Deine Nachricht ist gespeichert, aber der Turn ist im Modell abgebrochen — nochmal schreiben hilft meist.\n\n(Technisch: ${reason})`;
}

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
 * Sends one user message on `sessionKey` and waits for the complete reply,
 * calling `onDelta` (if given) with each content fragment as it arrives so a
 * caller can pipe it live to the browser (see general-chat-turn.ts, which
 * forwards these onto emmy-bus's stream channel). `stream:true` is used
 * regardless of whether a caller passes `onDelta` because a non-streaming
 * request would need its own, much longer, fixed response timeout; streaming
 * lets the connection just stay open exactly as long as the model keeps
 * producing tokens.
 */
export async function sendEmmyChatCompletionsTurn(
  sessionKey: string,
  message: string,
  model?: string,
  onDelta?: (delta: string) => void,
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
      const chunkObj = parsed as {
        model?: string;
        choices?: { delta?: { content?: string } }[];
        error?: { message?: string; type?: string };
      };
      // Model/limit failures arrive as an SSE `error` frame, not as an HTTP
      // status (the stream has already started). Ignoring it used to turn a
      // plain "Abo am Limit" into "stream endete ohne Text" and a silent,
      // doomed hooks retry (2026-09-22 12:11).
      if (chunkObj.error) {
        throw new ChatCompletionsError(chunkObj.error.message || "Gateway meldete einen Fehler", chunkObj.error.type);
      }
      if (chunkObj.model && !isAgentTarget(chunkObj.model)) servedModel = chunkObj.model;
      const delta = chunkObj.choices?.[0]?.delta?.content;
      if (typeof delta === "string") {
        text += delta;
        if (delta) onDelta?.(delta);
      }
    }
  }

  if (!text) {
    throw new ChatCompletionsError("Gateway chat/completions stream endete ohne Text");
  }
  // The Gateway's catch-all for a failure it can't map to an OpenAI error
  // type (openai-http: writeAssistantContentChunk "Error: internal error") —
  // a failed turn, not a reply to show.
  if (text.trim() === "Error: internal error") {
    throw new ChatCompletionsError("Gateway: internal error");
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

/**
 * Which backend model the Gateway session last ran on, e.g.
 * "claude-cli2/claude-sonnet-5". /v1/chat/completions never reports it (see
 * isAgentTarget), so this asks the session_status tool over /tools/invoke and
 * reads its "Model:" line. Undefined when the Gateway can't be asked — callers
 * then fall back to the model they requested.
 */
export async function fetchSessionModel(sessionKey: string): Promise<string | undefined> {
  if (!config.OPENCLAW_GATEWAY_TOKEN) return undefined;
  try {
    const res = await request(new URL("/tools/invoke", config.OPENCLAW_CHAT_COMPLETIONS_URL).toString(), {
      method: "POST",
      // Started concurrently with the turn's own stream now (see
      // general-chat-turn.ts), so a slow answer here is normally already
      // hidden behind the generation the user is watching live — this is
      // just the worst-case ceiling for a degraded Gateway, cut down from
      // the original 10s now that it's no longer the thing standing between
      // a finished turn and the reply showing up.
      headersTimeout: 4_000,
      bodyTimeout: 4_000,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.OPENCLAW_GATEWAY_TOKEN}`,
      },
      body: JSON.stringify({ tool: "session_status", args: { sessionKey }, sessionKey }),
    });
    const body = (await res.body.json().catch(() => null)) as { details?: { statusText?: string } } | null;
    const statusText = body?.details?.statusText ?? "";
    return statusText.match(/Model:\s*(\S+)/)?.[1];
  } catch {
    return undefined;
  }
}
