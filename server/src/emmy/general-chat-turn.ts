import type { EmmyMessage } from "@overlay/shared";
import {
  sendEmmyChatCompletionsTurn,
  isGatewayConnectionLoss,
  waitForGatewayHealthy,
  isRateLimitError,
  isBackendTimeoutError,
  fetchSessionModel,
} from "../openclaw/openclaw-chat-completions.js";
import { getModelOverride } from "../system/model-override.js";
import {
  ABO_MODELS,
  aboOfModel,
  otherAbo,
  getAboLimit,
  markAboLimited,
  noteAboAnswered,
  getLastAnsweredAbo,
  getAboSeen,
  type AboId,
} from "./abo-state.js";
import { expiryFromHint, clearClaudeLimit, markBothClaudeAbosLimited } from "./claude-limit-state.js";
import { appendMessage } from "./emmy-store.js";
import { publishEmmyMessage } from "./emmy-bus.js";
import { indexMessageForMemory } from "./emmy-memory.js";
import { splitAttachMarkers } from "./emmy-attachments.js";
import { splitOptionMarkers } from "./emmy-options.js";

/**
 * One general-chat turn over /v1/chat/completions with the two Claude
 * subscriptions ("Abos") handled Overlay-side:
 *
 * 1. The Abo picked in the sidebar widget goes first, the other one is ALWAYS
 *    behind it. (Until 2026-09-22 a pick pinned one Abo with no fallback at
 *    all — a limit on it meant a dead turn while the other Abo sat idle.)
 * 2. An Abo already known to be at its limit is skipped until its reset time.
 *    Same idea for an Abo whose CLI process just hung (Gateway watchdog killed
 *    it with no output) — that's this specific process, not a real limit, so
 *    it's retried on the other Abo immediately rather than parked (2026-09-30).
 * 3. Whichever Abo takes the turn gets the part of the conversation its own
 *    Claude session hasn't seen yet — OpenClaw doesn't carry it across.
 * 4. The Abo that really answered is read back from the Gateway session and
 *    stored on the reply; a change from the previous reply is noted visibly.
 * 5. Both at their limit → BothAbosLimitedError; the caller pauses the chat
 *    and the scheduler resends automatically once one Abo is back.
 */

export class BothAbosLimitedError extends Error {
  constructor(readonly expectedBackAt: number, readonly hints: string[]) {
    super("Beide Claude-Abos sind am Limit");
  }
}

/** Max. messages / chars per message handed over to an Abo that missed them. */
const HANDOVER_MAX_MESSAGES = 6;
const HANDOVER_MAX_CHARS = 600;

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
}

/**
 * Messages `abo`'s session hasn't seen. When Abo 1 is asked, the Gateway may
 * itself hand the turn to Abo 2 (its configured fallback), so the handover
 * then covers whatever EITHER Abo missed.
 */
async function handoverFor(chatId: string, abo: AboId, history: EmmyMessage[]): Promise<EmmyMessage[]> {
  const seenSelf = await getAboSeen(chatId, abo);
  const seenOther = await getAboSeen(chatId, otherAbo(abo));
  if (!seenSelf && !seenOther) return []; // nothing tracked for this chat yet (fresh chat or first turn after deploy)

  let since: string | undefined = seenSelf;
  if (abo === 1 && seenOther && (!since || seenOther < since)) since = seenOther;

  const missed = since ? history.filter((m) => m.at > since!) : history;
  return missed.slice(-HANDOVER_MAX_MESSAGES);
}

function withHandover(message: string, missed: EmmyMessage[]): string {
  if (missed.length === 0) return message;
  const lines = missed.map((m) => {
    const who = m.role === "me" ? "Aaron" : "Emmy";
    const text = m.text.length > HANDOVER_MAX_CHARS ? `${m.text.slice(0, HANDOVER_MAX_CHARS)}…` : m.text;
    return `${who} (${formatClock(Date.parse(m.at))}): ${text}`;
  });
  return [
    "[Overlay: Verlauf, der dir evtl. fehlt — dieser Chat lief zwischendurch über das andere Claude-Abo, dessen Sitzung du nicht siehst. Nur als Kontext, nicht einzeln beantworten.]",
    ...lines,
    "[Ende Verlauf]",
    "",
    message,
  ].join("\n");
}

async function sendSurvivingRestart(
  sessionKey: string,
  message: string,
  model: string,
  onGatewayRestart?: () => void,
): Promise<{ text: string }> {
  try {
    return await sendEmmyChatCompletionsTurn(sessionKey, message, model);
  } catch (err) {
    // Gateway restarted under this turn (or was mid-restart when it went
    // out): wait for it and resend once instead of surfacing "fetch failed".
    // The note tells the agent the previous attempt may have done part of
    // the work already, so it checks before repeating it.
    if (!isGatewayConnectionLoss(err)) throw err;
    console.error(`[emmy] gateway connection lost during general turn (${(err as Error).message}); waiting for restart`);
    if (!(await waitForGatewayHealthy())) throw err;
    onGatewayRestart?.();
    return sendEmmyChatCompletionsTurn(
      sessionKey,
      `[Overlay-Hinweis: Das Gateway wurde während des vorigen Versuchs zu dieser Nachricht neu gestartet, der Turn ist abgebrochen. Prüfe kurz, was davon schon erledigt ist, bevor du etwas doppelt machst.]\n\n${message}`,
      model,
    );
  }
}

export interface GeneralChatTurnResult {
  /** Undefined when the agent chose not to answer ("No response from OpenClaw."). */
  reply: EmmyMessage | undefined;
  abo: AboId | undefined;
  model: string;
}

export async function runGeneralChatTurn(opts: {
  chatId: string;
  chatTitle: string;
  sessionKey: string;
  /** Fully built completions message (buildEmmyChatCompletionsMessage). */
  message: string;
  /** Chat messages BEFORE the one(s) this turn answers, oldest first. */
  history: EmmyMessage[];
  onGatewayRestart?: () => void;
}): Promise<GeneralChatTurnResult> {
  const preferred: AboId = aboOfModel(await getModelOverride()) ?? 1;
  const previous = await getLastAnsweredAbo();

  const limitedHints: string[] = [];
  let earliestBack = Number.POSITIVE_INFINITY;
  const noteLimited = (until: number, hint: string | null) => {
    earliestBack = Math.min(earliestBack, until);
    if (hint) limitedHints.push(hint);
  };

  for (const abo of [preferred, otherAbo(preferred)] as AboId[]) {
    const known = await getAboLimit(abo);
    if (known) {
      noteLimited(Date.parse(known.until), known.hint);
      continue;
    }

    const requestedModel = ABO_MODELS[abo];
    const missed = await handoverFor(opts.chatId, abo, opts.history);
    let text: string;
    try {
      ({ text } = await sendSurvivingRestart(opts.sessionKey, withHandover(opts.message, missed), requestedModel, opts.onGatewayRestart));
    } catch (err) {
      if (isRateLimitError(err)) {
        const hint = (err as Error).message;
        const until = expiryFromHint(hint);
        await markAboLimited(abo, until, hint);
        noteLimited(until, hint);
        console.error(`[emmy] Abo ${abo} at its limit (${hint}), trying the other one`);
        continue;
      }
      if (isBackendTimeoutError(err)) {
        // Not a limit — don't mark/park it, just try the other Abo's process.
        console.error(`[emmy] Abo ${abo}'s CLI process hung (${(err as Error).message}), trying the other one`);
        continue;
      }
      throw err;
    }

    const answeredModel = (await fetchSessionModel(opts.sessionKey)) ?? requestedModel;
    const answeredAbo = aboOfModel(answeredModel) ?? abo;
    if (answeredAbo !== abo) {
      // The Gateway fell back on its own — the requested Abo was at its limit.
      const until = expiryFromHint(undefined);
      await markAboLimited(abo, until, null);
    }
    await clearClaudeLimit();

    let aboNote: string | undefined;
    if (previous && previous.abo !== answeredAbo) {
      const otherLimit = await getAboLimit(otherAbo(answeredAbo));
      aboNote = otherLimit
        ? `Abo ${answeredAbo} hat übernommen — Abo ${otherAbo(answeredAbo)} ist am Limit, wieder ab ca. ${formatClock(Date.parse(otherLimit.until))}`
        : `Abo ${answeredAbo} hat übernommen`;
    }

    let reply: EmmyMessage | undefined;
    // The Gateway substitutes this literal when the agent's turn resolved to
    // nothing worth showing — match the hooks path's silence instead of
    // showing it (2026-09-19).
    if (text.trim() !== "No response from OpenClaw.") {
      // A tool-generated image/file Emmy wants shown as a real attachment
      // comes back as one or more trailing "ATTACH: <path>" lines (see the
      // instructions in emmy-turn-message.ts) — pull those out before
      // storing, so Aaron sees the picture, not a raw server path (2026-10-06,
      // root-caused from a case where the same image silently failed to
      // attach across three separate replies).
      const { text: textAfterAttachments, attachments } = await splitAttachMarkers(opts.chatId, text);
      // Clickable choice chips — see splitOptionMarkers/EmmyMessage.options's
      // doc comment. Runs after ATTACH so an OPTIONS line following a
      // picture doesn't end up swallowed by the same cleanup pass.
      const { text: cleanText, options } = splitOptionMarkers(textAfterAttachments);
      reply = await appendMessage(
        opts.chatId,
        "emmy",
        cleanText,
        attachments.length > 0 ? attachments : undefined,
        false,
        false,
        answeredModel,
        aboNote,
        options,
      );
      publishEmmyMessage(reply);
      void indexMessageForMemory(reply, opts.chatTitle).catch(() => {});
    }
    await noteAboAnswered(answeredAbo, answeredModel, opts.chatId, reply?.at ?? new Date().toISOString());
    return { reply, abo: answeredAbo, model: answeredModel };
  }

  const back = Number.isFinite(earliestBack) ? earliestBack : expiryFromHint(undefined);
  await markBothClaudeAbosLimited(limitedHints[0] ?? null, back);
  throw new BothAbosLimitedError(back, limitedHints);
}

/** Aaron-facing text for the pause, with the expected time both are back. */
export function bothLimitedNote(err: BothAbosLimitedError): string {
  return `Beide Claude-Abos sind gerade am Limit — das erste ist voraussichtlich ab ca. ${formatClock(err.expectedBackAt)} wieder frei. Deine Nachricht ist gespeichert: Ich schicke sie automatisch los, sobald eins frei ist (ich prüfe alle ~15 Minuten), und antworte dann hier. Du musst nichts nochmal schreiben.`;
}
