import { config } from "../config.js";
import type { EmmyChat, EmmyMessage } from "@overlay/shared";
import { appendMessage, appendPauseNoteWithResumeOffer, listChats, listMessages, updateChat } from "./emmy-store.js";
import { buildEmmyTurnMessage, buildEmmyChatCompletionsMessage, sessionKeyFor, turnModelFor } from "./emmy-turn-message.js";
import { sendEmmyHookTurnWithFallback } from "../openclaw/openclaw-webhook.js";
import { publishEmmyMessage } from "./emmy-bus.js";
import { markWorking, markIdle, isWorking } from "./emmy-activity.js";
import { runGeneralChatTurn, BothAbosLimitedError } from "./general-chat-turn.js";
import { appendAuditEntry } from "../audit/audit-log.js";
import { loadRoutingCatalog, resolveChatRouting } from "./model-routing.js";
import { getClaudeLimit } from "./claude-limit-state.js";

const ACTOR = "emmy-scheduler";

/**
 * A research turn that was accepted by the gateway but never posted an answer
 * (or even a progress ping) back to /api/emmy/inbound is considered stalled
 * after this many hours — the watchdog then re-dispatches it once on the
 * fallback model. Long deep-research runs are expected; this is well past any
 * legitimate "still reading sources" window with zero sign of life.
 */
const RESEARCH_STALL_HOURS = 1;
/** Give up (and tell Aaron) after this many watchdog re-dispatches. */
const RESEARCH_STALL_MAX_RETRIES = 2;
/** After N consecutive near-identical recurring answers, double the interval (capped). */
const RECURRING_REPEAT_LIMIT = 3;
const RECURRING_MAX_INTERVAL_HOURS = 24 * 7;

/** Rough "did she just say the same thing again" check for recurring-check backoff. */
function normaliseForRepeatCheck(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0-9]+/g, "")
    .replace(/[^a-zäöüß]+/g, " ")
    .trim();
}

function lastRecurringAnswersAreRepeating(messages: EmmyMessage[]): boolean {
  const emmyAnswers = messages.filter((m) => m.role === "emmy").slice(-RECURRING_REPEAT_LIMIT);
  if (emmyAnswers.length < RECURRING_REPEAT_LIMIT) return false;
  const norm = emmyAnswers.map((m) => normaliseForRepeatCheck(m.text));
  return norm.every((n) => n.length > 0 && n === norm[0]);
}

/**
 * 2026-09-12 (Aaron): recurring checks default to the cheap Gemini tier so
 * unattended background work never draws down the weekly Claude limit — but a
 * check on a heavy topic (finance, security, …) needs Sonnet's judgement to be
 * actually reliable, same "heavy" keyword list the general chat router uses
 * (data/model-routing.json), so there is one place to retune it, not two.
 */
async function isHeavyRecurringTopic(chat: EmmyChat, allMessages: EmmyMessage[]): Promise<boolean> {
  const catalog = await loadRoutingCatalog();
  const firstUserMessage = allMessages.find((m) => m.role === "me")?.text ?? "";
  const haystack = `${chat.title} ${firstUserMessage}`.toLowerCase();
  return catalog.escalation.heavyKeywords.some((k) => haystack.includes(k));
}

function isDue(chat: EmmyChat, now: number): boolean {
  if (chat.kind !== "task" || chat.status === "done") return false;
  if (chat.category !== "recurring" || !chat.intervalHours) return false;
  const last = chat.lastRecurringCheckAt ?? chat.createdAt;
  return now - new Date(last).getTime() >= chat.intervalHours * 3_600_000;
}

/**
 * One tick of the recurring-tasks scheduler: finds every "recurring" task
 * chat whose interval has elapsed, and drives one OpenClaw agent turn per
 * chat via the same sendEmmyHookTurn/buildEmmyTurnMessage path a manual
 * message uses (emmy.routes.ts) — no parallel implementation.
 *
 * Pure logic, no timer/process code — called from the token-authenticated
 * POST /api/emmy/scheduler/run-now route (emmy-scheduler.routes.ts), which
 * the overlay-emmy-scheduler systemd timer hits via emmy-scheduler.cli.ts.
 * Deliberately NOT called by mutating emmy-store directly from a separate
 * process: emmy-store.ts keeps its JSON store cached in memory per process
 * and only refreshes that cache on its own writes, so a second process
 * writing lastRecurringCheckAt straight to disk would get silently reverted
 * the next time this (the real, long-running) server process writes
 * anything else to the Emmy store. Running the tick in-process, behind an
 * HTTP call, keeps the store's single in-memory cache authoritative.
 *
 * Each chat is isolated in its own try/catch — one dead OpenClaw turn (or a
 * gateway outage) must not stop the rest of an otherwise-due batch, and a
 * failed chat's lastRecurringCheckAt is left untouched so the next tick
 * retries it instead of silently skipping a check.
 */
export async function runRecurringTasksTick(): Promise<{ triggered: string[]; failed: string[] }> {
  const now = Date.now();
  const chats = await listChats();
  const due = chats.filter((chat) => isDue(chat, now));

  const triggered: string[] = [];
  const failed: string[] = [];

  for (const chat of due) {
    try {
      // A turn for this chat is already in flight (a live message from Aaron,
      // or another tick) — OpenClaw holds a session-level lock for the whole
      // run, so dispatching now would just collide with it instead of
      // reaching Claude. Skip; isDue() will fire again next tick.
      if (isWorking(chat.id)) continue;

      const allMessages = await listMessages(chat.id);

      // Anti-repetition backoff: if her last few automatic answers here were
      // all effectively identical, the check has ossified (same stale query
      // every run). Widen the cadence instead of firing another empty round —
      // she can't reliably change her own interval from inside a turn.
      if (chat.intervalHours && lastRecurringAnswersAreRepeating(allMessages)) {
        const widened = Math.min(chat.intervalHours * 2, RECURRING_MAX_INTERVAL_HOURS);
        if (widened !== chat.intervalHours) {
          await updateChat(chat.id, {
            intervalHours: widened,
            lastRecurringCheckAt: new Date(now).toISOString(),
          });
          console.error(
            `[emmy-scheduler] chat ${chat.id} produced ${RECURRING_REPEAT_LIMIT} near-identical answers in a row — ` +
              `interval ${chat.intervalHours}h -> ${widened}h, skipping this tick.`,
          );
          continue;
        }
      }

      const recentMessages = allMessages.slice(-config.EMMY_MEMORY_RECENT_MESSAGES);
      const userText = `[Automatischer wiederkehrender Check, alle ${chat.intervalHours}h] Bitte die Aufgabe dieses Chats erneut prüfen und ein Update posten.`;
      const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, userText, recentMessages, chat.category, chat.researchPhase, {
        isFirstMessage: false, // recurring check on an existing chat, never the chat's first turn
      });
      const heavy = await isHeavyRecurringTopic(chat, allMessages);
      await sendEmmyHookTurnWithFallback(
        sessionKeyFor(chat.id),
        "Overlay Scheduler",
        prompt,
        heavy ? undefined : config.EMMY_RECURRING_MODEL || undefined,
        config.EMMY_RECURRING_FALLBACK_MODEL || undefined,
      );
      await updateChat(chat.id, { lastRecurringCheckAt: new Date(now).toISOString() });
      markWorking(chat.id, undefined, undefined, chat.category);
      triggered.push(chat.id);
    } catch (err) {
      console.error(`[emmy-scheduler] chat ${chat.id} failed: ${(err as Error).message}`);
      failed.push(chat.id);
    }
  }

  if (triggered.length > 0 || failed.length > 0) {
    await appendAuditEntry({
      type: "recurring_task_triggered",
      actor: ACTOR,
      detail: `triggered=${triggered.length} failed=${failed.length}`,
    });
  }

  return { triggered, failed };
}

/**
 * Posts the visible "pausing, not degrading" note and marks the chat so
 * runClaudeLimitResumeTick picks it up instead of any other tick renudging
 * it every 15 minutes. Shared by the due-check and stall-watchdog ticks (see
 * also the equivalent inline version in emmy.routes.ts for the two live
 * dispatch paths — same message, different file, not worth a shared module
 * for two call sites each).
 */
async function pauseForClaudeLimit(chatId: string): Promise<void> {
  const note = await appendPauseNoteWithResumeOffer(
    chatId,
    "Beide Claude-Kontingente sind gerade aufgebraucht. Ich pausiere diese Recherche, statt sie mit einem schwächeren Modell zu Ende zu bringen — sobald wieder Kapazität da ist, mache ich automatisch weiter (Prüfung alle ~15 Minuten).",
  );
  publishEmmyMessage(note);
  await updateChat(chatId, { status: "in_progress", claudeLimitPausedAt: new Date().toISOString() });
}

function isResearchStatusCheckDue(chat: EmmyChat, now: number): boolean {
  if (chat.kind !== "task" || chat.status === "done") return false;
  if (chat.category !== "research" || !chat.dueAt) return false;
  // Already delivered her first summary (or this was already nudged once) —
  // buildEmmyTurnMessage's due-passed block only applies pre-discussion, and
  // dueCheckSentAt makes this fire once per task, not every 15-minute tick.
  // A chat paused for a Claude-limit (claudeLimitPausedAt) is handled by
  // runClaudeLimitResumeTick instead, not renudged here.
  if (chat.researchPhase === "discussion" || chat.dueCheckSentAt || chat.claudeLimitPausedAt) return false;
  return now >= new Date(chat.dueAt).getTime();
}

/**
 * One tick of the research-due-check: finds every "research" task chat whose
 * stated dueAt has passed while she's still in the initial research phase (no
 * summary posted yet), and drives one turn per chat asking her explicitly for
 * a status — the actual "need more time vs. here's the result" instructions
 * live in buildEmmyTurnMessage's due-passed branch, not here, same split as
 * runRecurringTasksTick above. Marked with dueCheckSentAt so a task that
 * replies "need 2 more hours" (an activity-only ping, no "text" — see
 * emmy-inbound.routes.ts) isn't re-nudged on every subsequent tick; Aaron can
 * always check back manually via a normal chat message in the meantime.
 */
export async function runResearchDueChecksTick(): Promise<{ triggered: string[]; failed: string[] }> {
  const now = Date.now();
  const chats = await listChats();
  const due = chats.filter((chat) => isResearchStatusCheckDue(chat, now));

  const triggered: string[] = [];
  const failed: string[] = [];

  for (const chat of due) {
    try {
      // See runRecurringTasksTick's isWorking guard above — same lock collision risk.
      if (isWorking(chat.id)) continue;
      if ((await getClaudeLimit()).limited) {
        await pauseForClaudeLimit(chat.id);
        continue;
      }
      const recentMessages = (await listMessages(chat.id)).slice(-config.EMMY_MEMORY_RECENT_MESSAGES);
      const userText = `[Automatischer Status-Check] Das Zeitfenster für diese Recherche ist abgelaufen. Wie ist der Stand?`;
      const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, userText, recentMessages, chat.category, chat.researchPhase, {
        dueAt: chat.dueAt,
        sourceBound: chat.sourceBound,
        isFirstMessage: false, // due-check on an existing research chat
      });
      await sendEmmyHookTurnWithFallback(
        sessionKeyFor(chat.id),
        "Overlay Scheduler",
        prompt,
        turnModelFor(chat.category, chat.researchPhase) || undefined,
        [config.EMMY_RESEARCH_FALLBACK_MODEL || undefined, config.EMMY_RESEARCH_FALLBACK_MODEL_2 || undefined],
      );
      await updateChat(chat.id, { dueCheckSentAt: new Date(now).toISOString() });
      markWorking(chat.id, undefined, undefined, chat.category);
      triggered.push(chat.id);
    } catch (err) {
      console.error(`[emmy-scheduler] research due-check for chat ${chat.id} failed: ${(err as Error).message}`);
      failed.push(chat.id);
    }
  }

  if (triggered.length > 0 || failed.length > 0) {
    await appendAuditEntry({
      type: "research_due_check_triggered",
      actor: ACTOR,
      detail: `triggered=${triggered.length} failed=${failed.length}`,
    });
  }

  return { triggered, failed };
}

/** A research task the watchdog considers stuck: accepted into "in_progress" but
 *  no real answer has landed and nothing has happened for RESEARCH_STALL_HOURS. */
function isResearchStalled(chat: EmmyChat, lastMessageAt: number, now: number): boolean {
  if (chat.kind !== "task" || chat.status !== "in_progress") return false;
  if (chat.category !== "research" || chat.researchPhase === "discussion") return false;
  // Already paused for a Claude limit — runClaudeLimitResumeTick owns it now.
  if (chat.claudeLimitPausedAt) return false;
  const refs = [
    new Date(chat.createdAt).getTime(),
    chat.dueCheckSentAt ? new Date(chat.dueCheckSentAt).getTime() : 0,
    chat.researchStallNudgedAt ? new Date(chat.researchStallNudgedAt).getTime() : 0,
    lastMessageAt,
  ].filter((n) => Number.isFinite(n) && n > 0);
  const since = Math.max(...refs);
  return now - since >= RESEARCH_STALL_HOURS * 3_600_000;
}

/**
 * One tick of the stalled-research watchdog. A research turn is fire-and-return
 * (openclaw-webhook.ts): the gateway accepting it (HTTP 200) does not mean the
 * agent turn will ever finish and POST an answer back to /api/emmy/inbound. If
 * it dies mid-run — the Gemini flash model stalling into a 429-backoff loop
 * until the gateway timeout is the known culprit — the chat just hangs on
 * "in_progress" forever, and isResearchStatusCheckDue() stops nudging it once
 * dueCheckSentAt is set. This re-dispatches such a chat up to
 * RESEARCH_STALL_MAX_RETRIES times on the fallback model, then posts a visible
 * message so Aaron knows it's dead instead of silently waiting.
 */
export async function runStalledResearchWatchdogTick(): Promise<{ redispatched: string[]; gaveUp: string[] }> {
  const now = Date.now();
  const chats = await listChats();

  const redispatched: string[] = [];
  const gaveUp: string[] = [];

  for (const chat of chats) {
    const messages = await listMessages(chat.id);
    // Only Emmy's own messages count as a sign of life. Aaron nudging "did
    // this start yet?" is stored as a "me" message and must not reset the
    // stall clock — that would mask a turn that died on the gateway without
    // ever answering.
    const lastEmmyMessage = [...messages].reverse().find((m) => m.role === "emmy");
    const lastMessageAt = lastEmmyMessage ? new Date(lastEmmyMessage.at).getTime() : 0;
    if (!isResearchStalled(chat, lastMessageAt, now)) continue;
    // See runRecurringTasksTick's isWorking guard — same lock collision risk;
    // a turn already in flight means this chat isn't actually stalled.
    if (isWorking(chat.id)) continue;

    const retries = chat.researchStallRetries ?? 0;

    if (retries >= RESEARCH_STALL_MAX_RETRIES) {
      if (retries === RESEARCH_STALL_MAX_RETRIES) {
        const note = await appendMessage(
          chat.id,
          "emmy",
          `Ich komme bei dieser Recherche nicht durch — der Auftrag wird zwar angenommen, aber der Durchlauf bricht serverseitig ab, bevor ein Ergebnis zurückkommt (nach ${RESEARCH_STALL_MAX_RETRIES} automatischen Neuversuchen). Am besten den Task neu anlegen oder mir hier kurz schreiben, dann stoße ich ihn manuell wieder an.`,
        );
        publishEmmyMessage(note);
        await updateChat(chat.id, { researchStallRetries: retries + 1 });
        gaveUp.push(chat.id);
      }
      continue;
    }

    // Both Claude accounts limited: a redispatch here would fall through to
    // EMMY_RESEARCH_FALLBACK_MODEL_2 (Gemini) and count against the retry
    // budget for a run that was never going to reach Claude anyway. Pause
    // instead — no retry spent, runClaudeLimitResumeTick resumes it once the
    // limit clears.
    if ((await getClaudeLimit()).limited) {
      await pauseForClaudeLimit(chat.id);
      continue;
    }

    try {
      const recentMessages = messages.slice(-config.EMMY_MEMORY_RECENT_MESSAGES);
      const userText = `[Automatischer Watchdog] Zu dieser Recherche kam bisher keine Antwort zurück — der vorige Durchlauf ist abgebrochen. Bitte die Recherche neu aufnehmen und wie vereinbart einen Zwischenstand bzw. das Ergebnis an /api/emmy/inbound posten.`;
      const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, userText, recentMessages, chat.category, chat.researchPhase, {
        dueAt: chat.dueAt,
        sourceBound: chat.sourceBound,
        // Deliberately full instructions here (not isFirstMessage: false like
        // the other scheduler call sites): this fires precisely when the
        // prior turn died mid-run, so we can't be sure the model ever
        // actually saw/retained the full protocol from an earlier turn.
        isFirstMessage: true,
      });
      // Skip the (suspect) primary research model entirely on a re-dispatch —
      // start straight at fallback tier 1 (the other Claude account), then
      // walk the rest of the chain if that's also down. Reuses
      // sendEmmyHookTurnWithFallback's chain/dedup logic rather than a bespoke
      // single-model call, so this stays in sync with the rest of the chain.
      await sendEmmyHookTurnWithFallback(
        sessionKeyFor(chat.id),
        "Overlay Watchdog",
        prompt,
        config.EMMY_RESEARCH_FALLBACK_MODEL || undefined,
        [config.EMMY_RESEARCH_FALLBACK_MODEL_2 || undefined],
      );
      await updateChat(chat.id, {
        researchStallRetries: retries + 1,
        researchStallNudgedAt: new Date(now).toISOString(),
      });
      markWorking(chat.id, undefined, undefined, chat.category);
      redispatched.push(chat.id);
    } catch (err) {
      console.error(`[emmy-scheduler] stalled-research re-dispatch for chat ${chat.id} failed: ${(err as Error).message}`);
    }
  }

  if (redispatched.length > 0 || gaveUp.length > 0) {
    await appendAuditEntry({
      type: "research_watchdog_ran",
      actor: ACTOR,
      detail: `redispatched=${redispatched.length} gaveUp=${gaveUp.length}`,
    });
  }

  return { redispatched, gaveUp };
}

/**
 * One tick of the Claude-limit resume check (Aaron, 2026-09-12): finds every
 * chat paused by pauseForClaudeLimit()/the equivalent inline checks in
 * emmy.routes.ts, and — once getClaudeLimit() reports the limit has cleared
 * (a real recovery, or the optimistic reset-hint TTL simply expiring, see
 * claude-limit-state.ts) — redispatches each one with a plain "continue" turn
 * on the normal primary-then-SONNET_B chain, same models a live message
 * would use. If the TTL guess turned out to be too early and Claude is still
 * actually limited, the redispatch falls through to the Gemini tier again —
 * per emmy-turn-message.ts's research-fallback instructions the model then
 * marks that answer "interim", so it does not count as the task being done;
 * the next tick, ~15 minutes later, simply tries again. Runs off the same
 * systemd-timer-driven /run-now endpoint as the other ticks, so the guarantee
 * holds across an Overlay or gateway restart: the pause/resume state lives on
 * disk (emmy-chats.json + claude-limit.json), not in any in-memory process
 * that a restart could wipe.
 */
/**
 * General chat paused because both Claude Abos were at their limit
 * (emmy.routes.ts): sends every message Aaron wrote since the pause as one
 * turn. Still limited → stays paused silently, the next tick tries again.
 */
/**
 * @param from Pending-since timestamp to resend from — defaults to the
 *   Claude-limit pause field so every existing call site keeps working
 *   unchanged; runInterruptedDispatchResumeTick passes dispatchInFlightSince
 *   instead, for a different pause reason (see its own doc comment).
 * @param reasonPrefix Prepended to the resent text so Aaron sees the honest
 *   reason this is arriving late, not a generic one that doesn't fit every
 *   trigger.
 */
async function resendPausedGeneralChat(
  chat: EmmyChat,
  from: string | null | undefined = chat.claudeLimitPendingFrom,
  reasonPrefix = "[Automatisch nachgereicht — beide Claude-Abos waren am Limit.",
): Promise<void> {
  try {
    const messages = await listMessages(chat.id);
    const pending = from ? messages.filter((m) => m.role === "me" && m.at >= from) : [];
    if (!from || pending.length === 0) {
      await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null, dispatchInFlightSince: null });
      return;
    }
    const since = new Date(from).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
    const text = `${reasonPrefix} Aarons Nachricht(en) seit ${since}:]\n\n${pending.map((m) => m.text).join("\n\n")}`;
    await runGeneralChatTurn({
      chatId: chat.id,
      chatTitle: chat.title,
      sessionKey: sessionKeyFor(chat.id),
      message: buildEmmyChatCompletionsMessage(text, [], { isFirstMessage: false }),
      history: messages.filter((m) => m.at < from),
    });
    await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null, dispatchInFlightSince: null });
  } catch (err) {
    if (err instanceof BothAbosLimitedError) return; // still limited — stays paused
    console.error(`[emmy-scheduler] resending paused general chat failed: ${(err as Error).message}`);
    await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null, dispatchInFlightSince: null });
    const note = await appendMessage(
      chat.id,
      "emmy",
      `Ich wollte deine Nachricht nachschicken — das ist aber schiefgegangen (${(err as Error).message}). Schreib sie bitte einfach nochmal.`,
    );
    publishEmmyMessage(note);
  } finally {
    markIdle(chat.id);
  }
}

/**
 * Non-research task chat paused because both Claude Abos were at their limit
 * (emmy.routes.ts): sends every message Aaron wrote since the pause as one
 * hook turn on the normal routed chain (Sonnet → Abo B, never Gemini).
 */
/** See resendPausedGeneralChat's doc comment — same from/reasonPrefix generalization, same reason. */
async function resendPausedTaskChat(
  chat: EmmyChat,
  from: string = chat.claudeLimitPendingFrom!,
  reasonPrefix = "[Automatisch nachgereicht — beide Claude-Abos waren am Limit.",
): Promise<void> {
  const messages = await listMessages(chat.id);
  const pending = messages.filter((m) => m.role === "me" && m.at >= from);
  if (pending.length === 0) {
    await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null, dispatchInFlightSince: null });
    return;
  }
  const since = new Date(from).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
  const text = `${reasonPrefix} Aarons Nachricht(en) seit ${since}:]\n\n${pending.map((m) => m.text).join("\n\n")}`;
  const recentMessages = messages.filter((m) => m.at < from).slice(-2);
  const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, text, recentMessages, chat.category, chat.researchPhase, {
    dueAt: chat.dueAt,
    isFirstMessage: false,
  });
  const routing = await resolveChatRouting({ text, isFirstMessage: false, hasAttachments: false }, { claudeLimited: false });
  await sendEmmyHookTurnWithFallback(sessionKeyFor(chat.id), `Overlay-Aufgabe: ${chat.title}`, prompt, routing.model, routing.fallbacks);
  await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null, dispatchInFlightSince: null });
  markWorking(chat.id, undefined, undefined, chat.category);
}

/**
 * One chat's half of runClaudeLimitResumeTick's loop, pulled out so the
 * "Jetzt nochmal versuchen" button (emmy.routes.ts's POST
 * /:id/resume-now, Aaron 2026-10-12) can resume exactly one chat on demand
 * without waiting for — or being blocked by — the tick's own
 * getClaudeLimit() gate below. That gate exists to save the tick a wasted
 * round-trip on every ~15min pass while the limit is still obviously up;
 * a human pressing a button already knows that and wants a real, current
 * attempt regardless, which is also the one honest way to recover from the
 * cached claude-limit flag itself being stale (the 2026-10-07 "resets 9am"
 * misread is exactly this: the tick would have sat out another 8 hours).
 */
async function resumeOneClaudeLimitedChat(chat: EmmyChat): Promise<boolean> {
  if (isWorking(chat.id)) return false;
  if (chat.kind !== "task") {
    // General chat: resend what Aaron wrote during the pause. Not awaited —
    // a real turn can run for minutes and the caller (tick or button route)
    // is a short-lived request either way.
    markWorking(chat.id, "Ein Claude-Abo ist wieder frei — ich schicke deine Nachricht jetzt los…");
    void resendPausedGeneralChat(chat);
    return true;
  }
  if (chat.category !== "research" && chat.claudeLimitPendingFrom) {
    await resendPausedTaskChat(chat);
    return true;
  }
  const recentMessages = (await listMessages(chat.id)).slice(-config.EMMY_MEMORY_RECENT_MESSAGES);
  const userText = `[Automatische Fortsetzung] Das Claude-Kontingent ist wieder verfügbar. Bitte diese Recherche wie ursprünglich vereinbart fortsetzen bzw. abschließen.`;
  const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, userText, recentMessages, chat.category, chat.researchPhase, {
    dueAt: chat.dueAt,
    sourceBound: chat.sourceBound,
    isFirstMessage: false,
  });
  await sendEmmyHookTurnWithFallback(
    sessionKeyFor(chat.id),
    "Overlay Scheduler",
    prompt,
    turnModelFor(chat.category, chat.researchPhase) || undefined,
    [config.EMMY_RESEARCH_FALLBACK_MODEL || undefined, config.EMMY_RESEARCH_FALLBACK_MODEL_2 || undefined],
  );
  await updateChat(chat.id, { claudeLimitPausedAt: null });
  markWorking(chat.id, undefined, undefined, chat.category);
  return true;
}

export async function runClaudeLimitResumeTick(): Promise<{ resumed: string[]; stillLimited: boolean }> {
  const chats = await listChats();
  const paused = chats.filter((chat) => chat.claudeLimitPausedAt && chat.status !== "done");
  if (paused.length === 0) return { resumed: [], stillLimited: false };
  if ((await getClaudeLimit()).limited) return { resumed: [], stillLimited: true };

  const resumed: string[] = [];
  for (const chat of paused) {
    try {
      if (await resumeOneClaudeLimitedChat(chat)) resumed.push(chat.id);
    } catch (err) {
      console.error(`[emmy-scheduler] claude-limit resume for chat ${chat.id} failed: ${(err as Error).message}`);
    }
  }

  if (resumed.length > 0) {
    await appendAuditEntry({ type: "claude_limit_resumed", actor: ACTOR, detail: `resumed=${resumed.length}` });
  }

  return { resumed, stillLimited: false };
}

/**
 * Manual, immediate resume for exactly one chat — the "Jetzt nochmal
 * versuchen" button on a pause note (see EmmyMessage.offersResume's doc
 * comment). Returns a short, Aaron-facing reason when there is nothing to
 * do, so the route can respond usefully instead of silently no-op'ing.
 */
export async function resumeChatNow(chatId: string): Promise<{ ok: boolean; reason?: string }> {
  const chat = (await listChats()).find((c) => c.id === chatId);
  if (!chat) return { ok: false, reason: "Chat nicht gefunden." };
  if (!chat.claudeLimitPausedAt) return { ok: false, reason: "Hier ist gerade nichts pausiert." };
  if (isWorking(chat.id)) return { ok: false, reason: "Läuft schon — ein Versuch ist bereits unterwegs." };
  try {
    const resumed = await resumeOneClaudeLimitedChat(chat);
    if (resumed) {
      await appendAuditEntry({ type: "claude_limit_resumed", actor: "manual-button", detail: `chat=${chatId}` });
    }
    return { ok: resumed, reason: resumed ? undefined : "Konnte gerade nicht gestartet werden." };
  } catch (err) {
    console.error(`[emmy-scheduler] manual resume for chat ${chatId} failed: ${(err as Error).message}`);
    return { ok: false, reason: (err as Error).message };
  }
}

/**
 * Finds every chat where a dispatch was still marked in-flight on the last
 * read — meaning Overlay itself died mid-dispatch (a pm2 restart kills the
 * whole in-memory call stack driving that HTTP request, so neither its
 * catch nor its finally in emmy.routes.ts ever got to run and clear the
 * marker) — and resends automatically. Same "paused, then resumed off
 * disk-persisted state" shape as runClaudeLimitResumeTick, for a different
 * pause reason: see dispatchInFlightSince's doc comment in emmy-types.ts.
 *
 * Runs off the same systemd-timer-driven /run-now endpoint as the other
 * ticks, AND once right at server startup (index.ts) — the whole point is
 * recovering from the restart that just happened, so waiting for the next
 * periodic tick (~15min) would leave Aaron looking at a dead chat for most
 * of that window. isWorking(chat.id) is the correct "is this actually still
 * stuck" check even right after a restart: a freshly started process can
 * never have isWorking(chat.id) true for a chat it hasn't dispatched
 * anything for yet, so a lingering dispatchInFlightSince with isWorking
 * false can only mean the marker predates this process.
 */
export async function runInterruptedDispatchResumeTick(): Promise<{ resumed: string[] }> {
  const chats = await listChats();
  const stuck = chats.filter((chat) => chat.dispatchInFlightSince && !isWorking(chat.id));
  if (stuck.length === 0) return { resumed: [] };

  const restartReasonPrefix =
    "[Automatisch nachgereicht — Overlay wurde neu gestartet, während ich an deiner Nachricht gearbeitet habe.";
  const resumed: string[] = [];
  for (const chat of stuck) {
    const from = chat.dispatchInFlightSince!;
    try {
      if (chat.kind !== "task") {
        markWorking(chat.id, "Overlay ist neu gestartet — ich schicke deine Nachricht jetzt nochmal los…");
        void resendPausedGeneralChat(chat, from, restartReasonPrefix);
        resumed.push(chat.id);
        continue;
      }
      if (chat.category !== "research") {
        await resendPausedTaskChat(chat, from, restartReasonPrefix);
        resumed.push(chat.id);
        continue;
      }
      // Research task: same shape as runClaudeLimitResumeTick's research
      // branch, honest about the actual reason instead of a Claude limit.
      const recentMessages = (await listMessages(chat.id)).slice(-config.EMMY_MEMORY_RECENT_MESSAGES);
      const userText =
        "[Automatische Fortsetzung] Overlay wurde neu gestartet, während ich an dieser Aufgabe gearbeitet habe. Bitte wie zuvor vereinbart fortsetzen bzw. abschließen.";
      const prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, userText, recentMessages, chat.category, chat.researchPhase, {
        dueAt: chat.dueAt,
        sourceBound: chat.sourceBound,
        isFirstMessage: false,
      });
      await sendEmmyHookTurnWithFallback(
        sessionKeyFor(chat.id),
        "Overlay Scheduler",
        prompt,
        turnModelFor(chat.category, chat.researchPhase) || undefined,
        [config.EMMY_RESEARCH_FALLBACK_MODEL || undefined, config.EMMY_RESEARCH_FALLBACK_MODEL_2 || undefined],
      );
      await updateChat(chat.id, { dispatchInFlightSince: null });
      markWorking(chat.id, undefined, undefined, chat.category);
      resumed.push(chat.id);
    } catch (err) {
      console.error(`[emmy-scheduler] interrupted-dispatch resume for chat ${chat.id} failed: ${(err as Error).message}`);
      await updateChat(chat.id, { dispatchInFlightSince: null });
    }
  }

  if (resumed.length > 0) {
    await appendAuditEntry({ type: "interrupted_dispatch_resumed", actor: ACTOR, detail: `resumed=${resumed.length}` });
  }

  return { resumed };
}
