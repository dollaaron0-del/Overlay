import type { EmmyActivity, EmmyCategory, EmmyPulse } from "@overlay/shared";
import { publishEmmyActivity, publishEmmyMessage } from "./emmy-bus.js";
import { appendMessage } from "./emmy-store.js";

/**
 * Tracks what Emmy is currently doing per chat, so the chat can show "arbeitet
 * gerade daran" instead of leaving Aaron guessing whether a message was picked
 * up at all.
 *
 * Deliberately in-memory: a turn is handed to OpenClaw as fire-and-return
 * (openclaw-webhook.ts) and the answer comes back through /api/emmy/inbound,
 * so "busy" only describes turns this process itself dispatched. After a
 * restart we know nothing about in-flight turns, and claiming she is working
 * would be worse than showing nothing.
 *
 * Two things clear a busy chat: her reply arriving, or the note going stale.
 * The stale timeout exists because a turn that dies in OpenClaw never calls
 * back — without it a chat would spin forever.
 *
 * A stale timeout is a dead turn, not a slow one (research's own, far more
 * patient watchdog in emmy-scheduler.ts handles "still going" for that
 * category). For every other category, going stale means a reply is never
 * coming — the whole model-fallback chain can die before it ever reaches
 * /api/emmy/inbound (e.g. every configured model rate-limited/session-limited
 * at once), and until 2026-09-12 that just made the "arbeitet daran" bubble
 * quietly vanish with no visible message and no error, which read as OpenClaw
 * having silently dropped the request. dropStale now posts a real chat
 * message in that case, same idea as the research watchdog's give-up note.
 *
 * The grace period before "stale" differs by category: "research" turns are
 * expected to run for hours (deep, many-source research, sometimes
 * overnight) with pings spaced far apart, so a short timeout would wrongly
 * show a still-running research task as dead. instant/recurring turns are
 * expected to finish quickly, so they keep the tight timeout that actually
 * catches a dead turn promptly.
 *
 * `category` is only ever undefined for the general chat (task turns always
 * get an explicit category from classifyTask — see emmy-categorize.ts). The
 * general chat is exactly where a single turn is most likely to run long
 * (multi-step coding/exploration with Aaron watching live), so it gets its
 * own, more generous grace period rather than falling into the tight
 * instant/recurring default that was cutting the "still working" bubble off
 * mid-turn and reading as a crash.
 */
const DEFAULT_STALE_MS = 15 * 60 * 1000;
const GENERAL_STALE_MS = 60 * 60 * 1000;
const RESEARCH_STALE_MS = 12 * 60 * 60 * 1000;
const SWEEP_MS = 30 * 1000;

function staleMsFor(category?: EmmyCategory): number {
  if (category === "research") return RESEARCH_STALE_MS;
  if (category === undefined) return GENERAL_STALE_MS;
  return DEFAULT_STALE_MS;
}

/** Shown while a turn has been accepted but Emmy hasn't reported anything herself yet. */
export const DEFAULT_NOTE = "Emmy hat die Nachricht bekommen und arbeitet daran…";

const activities = new Map<string, EmmyActivity>();
// Per-chat stale grace period, set alongside the activity itself so a
// category correction mid-task (via /api/emmy/inbound) updates it too.
const staleLimits = new Map<string, number>();
// Category as of the last markWorking call, so dropStale can tell a dead
// research turn (handled by emmy-scheduler's own watchdog) from every other
// category, where staleness IS the failure signal.
const staleCategories = new Map<string, EmmyCategory | undefined>();
let sweeper: NodeJS.Timeout | null = null;

/**
 * Also used by emmy-run-watchdog.ts's active Gateway check (same meaning: a
 * turn went out and nothing ever came back) so the two mechanisms — this
 * sweep as the last-resort safety net, the watchdog for catching it in
 * seconds/tens of seconds instead of waiting out the full stale timeout —
 * read identically to Aaron regardless of which one caught it.
 */
export const STALE_NOTICE =
  "Dazu kam keine Antwort zurück — der Turn ist offenbar irgendwo abgebrochen (z. B. alle Modelle/Abos gerade ausgelastet), bevor eine Antwort ankam. Am besten nochmal schreiben, dann probier ich's neu.";

function notifyStale(chatId: string): void {
  appendMessage(chatId, "emmy", STALE_NOTICE)
    .then((message) => publishEmmyMessage(message))
    .catch((err) => console.error(`[emmy-activity] stale notice for chat ${chatId} failed: ${(err as Error).message}`));
}

function dropStale(now: number): boolean {
  let changed = false;
  for (const [chatId, activity] of activities) {
    const limit = staleLimits.get(chatId) ?? DEFAULT_STALE_MS;
    if (now - new Date(activity.updatedAt).getTime() > limit) {
      const category = staleCategories.get(chatId);
      activities.delete(chatId);
      staleLimits.delete(chatId);
      staleCategories.delete(chatId);
      changed = true;
      if (category !== "research") notifyStale(chatId);
    }
  }
  return changed;
}

function stopSweeperIfIdle(): void {
  if (activities.size === 0 && sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
}

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    if (dropStale(Date.now())) publish();
    stopSweeperIfIdle();
  }, SWEEP_MS);
  // Never hold the process open just to expire a note.
  sweeper.unref?.();
}

function publish(): void {
  publishEmmyActivity(listActivities());
}

/** Current activities, newest note first; stale entries are dropped on read. */
export function listActivities(): EmmyActivity[] {
  dropStale(Date.now());
  stopSweeperIfIdle();
  return [...activities.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/**
 * Whether a chat already has a live (non-stale) turn outstanding. Used to
 * tell "this dispatch failed because nothing is happening" apart from "this
 * dispatch failed because OpenClaw's session lock is still held by a turn we
 * dispatched earlier" — see emmy.routes.ts, where the latter must not clear
 * the former's still-valid "arbeitet daran" indicator.
 */
export function isWorking(chatId: string): boolean {
  dropStale(Date.now());
  return activities.has(chatId);
}

/**
 * Marks a chat as being worked on. Re-marking an already-busy chat keeps the
 * original `since` (the UI shows one continuous "seit …") and only refreshes
 * the note — that is how Emmy's own progress pings read as one running task.
 * sourcesSearched/knowledgeLevel behave the same way: a ping that omits them
 * keeps whatever was last reported instead of blanking the indicator.
 */
export function markWorking(
  chatId: string,
  note?: string,
  progress?: { sourcesSearched?: number; knowledgeLevel?: number },
  category?: EmmyCategory,
): EmmyActivity {
  const now = new Date().toISOString();
  const existing = activities.get(chatId);
  const activity: EmmyActivity = {
    chatId,
    note: note?.trim() || existing?.note || DEFAULT_NOTE,
    since: existing?.since ?? now,
    updatedAt: now,
    sourcesSearched: progress?.sourcesSearched ?? existing?.sourcesSearched,
    knowledgeLevel: progress?.knowledgeLevel ?? existing?.knowledgeLevel,
    // Same turn continuing (re-mark keeps `since`), so its pulse stays valid.
    pulse: existing?.pulse,
  };
  activities.set(chatId, activity);
  staleLimits.set(chatId, staleMsFor(category));
  staleCategories.set(chatId, category);
  startSweeper();
  publish();
  return activity;
}

/**
 * Attaches the Gateway's live pulse (emmy-pulse.ts) to a busy chat. Unlike
 * markWorking this deliberately leaves `note` and `updatedAt` alone: the note
 * is Emmy's own wording, and `updatedAt` is what the stale sweep measures —
 * a poll that merely confirms "still listed as running" must not keep a hung
 * turn from ever going stale. `since` guards against a late poll result
 * landing on the next turn of the same chat.
 */
export function setPulse(chatId: string, since: string, pulse: EmmyPulse): void {
  const activity = activities.get(chatId);
  if (!activity || activity.since !== since) return;
  activity.pulse = pulse;
  publish();
}

/** Clears a chat's activity. No-op (and no broadcast) if it wasn't busy. */
export function markIdle(chatId: string): void {
  if (!activities.delete(chatId)) return;
  staleLimits.delete(chatId);
  staleCategories.delete(chatId);
  stopSweeperIfIdle();
  publish();
}

/** Test seam: forget everything without broadcasting. */
export function resetActivityForTests(): void {
  activities.clear();
  staleLimits.clear();
  staleCategories.clear();
  stopSweeperIfIdle();
}
