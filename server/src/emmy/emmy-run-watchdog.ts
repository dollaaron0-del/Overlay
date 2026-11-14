import { hasActiveGatewayRun } from "../openclaw/openclaw-session-status.js";
import { isWorking, markIdle, markWorking, STALE_NOTICE } from "./emmy-activity.js";
import { sessionKeyFor } from "./emmy-turn-message.js";
import { appendMessage } from "./emmy-store.js";
import { publishEmmyMessage } from "./emmy-bus.js";

/**
 * Active watchdog for the hooks fallback path (sendEmmyHookTurnWithFallback,
 * openclaw-webhook.ts), which is fire-and-return: a 200 there only means
 * OpenClaw accepted the turn, not that it will ever answer — the actual
 * reply (if any) comes back later via a separate callback to
 * /api/emmy/inbound. If the whole model chain dies inside OpenClaw before it
 * ever calls back (e.g. every configured Abo/model rate-limited at once),
 * nothing tells Overlay. Until now the only thing that ever cleared the
 * "arbeitet daran" bubble in that case was emmy-activity.ts's stale sweep —
 * up to 60 minutes for the general chat (GENERAL_STALE_MS). This polls the
 * Gateway's own session state instead of just waiting that out, so a dead
 * turn reads as dead within tens of seconds, not an hour.
 *
 * Deliberately NOT started for emmy-scheduler.ts's own background dispatches
 * (recurring-check ticks, the Claude-limit resume tick, interrupted-dispatch
 * resume) — those are lower-stakes, not what Aaron is actively watching, and
 * already sit behind the normal (shorter, non-general) stale timeout. Scoped
 * to the live send path in emmy.routes.ts, where Aaron is looking at the
 * bubble right now.
 */
// `let`, not `const`: setPollIntervalMsForTests below overrides it so tests
// don't have to wait out the real 12s cadence.
let POLL_INTERVAL_MS = 12_000;
// Two consecutive "not running" reads, not one: a freshly dispatched turn's
// session row can briefly lag behind markWorking, and a single poll can hit
// a transient Gateway blip. Requiring two reads ~12s apart turns that into
// "really gone", not "checked once too early".
const CONFIRM_STREAK_NEEDED = 2;

interface WatcherState {
  timer: ReturnType<typeof setInterval>;
  misses: number;
  busy: boolean;
}

const watchers = new Map<string, WatcherState>();

/** Stops this chat's active check, if one is running. Safe to call unconditionally. */
export function stopWatchingHookTurn(chatId: string): void {
  const state = watchers.get(chatId);
  if (!state) return;
  clearInterval(state.timer);
  watchers.delete(chatId);
}

/**
 * Starts the active check for `chatId`'s just-dispatched hook-path turn.
 * No-op if one is already running for this chat (re-dispatch while a prior
 * turn is still being watched keeps the existing watcher — same sessionKey
 * either way).
 */
export function watchHookTurn(chatId: string): void {
  if (watchers.has(chatId)) return;
  const state: WatcherState = { misses: 0, busy: false, timer: null as unknown as ReturnType<typeof setInterval> };

  const tick = async () => {
    if (state.busy) return;
    state.busy = true;
    try {
      if (!isWorking(chatId)) {
        // Already cleared through the normal path (the answer landed, a
        // recognized failure was shown, or the stale sweep already caught
        // it) — nothing left for this watcher to do.
        stopWatchingHookTurn(chatId);
        return;
      }
      const active = await hasActiveGatewayRun(sessionKeyFor(chatId));
      if (active === false) {
        state.misses++;
        if (state.misses < CONFIRM_STREAK_NEEDED) return;
        stopWatchingHookTurn(chatId);
        if (!isWorking(chatId)) return; // settled through the normal path in the meantime
        markIdle(chatId);
        try {
          const note = await appendMessage(chatId, "emmy", STALE_NOTICE);
          publishEmmyMessage(note);
        } catch (err) {
          console.error(
            `[emmy-run-watchdog] posting the dead-turn notice for chat ${chatId} failed: ${(err as Error).message}`,
          );
        }
      } else {
        // true (still running) or undefined (Gateway couldn't be asked
        // right now) — neither is evidence the turn is dead.
        state.misses = 0;
        // Aaron (14.11.): "arbeitet daran" never changes, so a genuinely
        // stuck turn and a healthy long one look identical — he can't tell
        // which one he's looking at without asking. Only surface a positive
        // confirmation (active === true), not the undefined case (Gateway
        // unreachable right now isn't evidence of anything, and claiming
        // "confirmed" would be a lie). markWorking keeps `since` stable and
        // only refreshes the note, so this reads as one continuous task
        // with a live pulse, not a new one starting every 12s.
        if (active === true) {
          const uhr = new Date().toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin" });
          markWorking(chatId, `Arbeitet noch daran — beim Gateway zuletzt bestätigt um ${uhr}.`);
        }
      }
    } finally {
      state.busy = false;
    }
  };

  state.timer = setInterval(() => void tick(), POLL_INTERVAL_MS);
  state.timer.unref?.();
  watchers.set(chatId, state);
}

/** Test seam: stops every watcher and forgets them, without waiting for a real tick. */
export function resetRunWatchdogForTests(): void {
  for (const state of watchers.values()) clearInterval(state.timer);
  watchers.clear();
}

/** Test seam: the real 12s cadence would make every test slow. */
export function setPollIntervalMsForTests(ms: number): void {
  POLL_INTERVAL_MS = ms;
}
