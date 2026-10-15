import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { isClaudeModelId } from "./model-routing.js";
import { isAuthError } from "../openclaw/openclaw-chat-completions.js";

/**
 * Tracks whether Claude (both subscription accounts) is currently rate-limited,
 * so the Overlay chat can say so out loud instead of silently degrading to
 * Gemini for everything.
 *
 * Detection is Overlay-side and needs no extra cooperation from the agent
 * beyond the model id it already self-reports on /api/emmy/inbound: the
 * dispatch records which model it *asked* for, the inbound records which model
 * *answered*. Asked-for-Claude + answered-on-Gemini == Claude was limited at
 * that moment. A later turn that asks for and gets Claude clears it.
 *
 * The state auto-expires (resetHint time if the agent supplied one, otherwise a
 * default TTL) so conversation turns — which reroute straight to Gemini while
 * limited and would otherwise never probe Claude again — eventually retry and
 * self-heal.
 */

const FILE = path.join(process.cwd(), "data", "claude-limit.json");
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_TTL_MS = 8 * 60 * 60 * 1000;

/** One Abo's own reset time, for the "both limited" banner — see markBothClaudeAbosLimited. */
export interface PerAboLimitHint {
  abo: 1 | 2;
  hint: string | null;
  untilMs: number;
}

export interface ClaudeLimitState {
  limited: boolean;
  /** ISO timestamp the limit was first detected, or null. */
  since: string | null;
  /** Free-text reset hint the agent passed through from the rate-limit error, or null. */
  resetHint: string | null;
  /** ISO timestamp this state stops being trusted and a fresh probe is allowed. */
  expiresAt: string | null;
  /**
   * Set only by markBothClaudeAbosLimited (not by the single-Abo
   * noteAnsweredModel path below, which only ever concerns one Abo already
   * answering on a fallback) — each Abo's own reset time, so the "both
   * limited" banner can say when *each* comes back instead of just the
   * earlier of the two (Aaron, 2026-10-12: "da steht nicht von beiden abos
   * drin wann sie wieder zurückgesetzt werden").
   */
  perAboHints?: PerAboLimitHint[];
}

const CLEAR: ClaudeLimitState = { limited: false, since: null, resetHint: null, expiresAt: null, perAboHints: undefined };
let state: ClaudeLimitState = { ...CLEAR };

/**
 * Aaron, 2026-10-12: "Wäre es nicht sinnvoller nicht jede 15min zu checken
 * sondern nur bei der angegebenen Uhrzeit von Claude?" — the 15min systemd
 * timer (runClaudeLimitResumeTick, unchanged, stays as the backstop for when
 * a reset-hint estimate is wrong) is a cheap no-op until expiresAt anyway,
 * but it still means up to ~15min of extra waiting after a correct estimate
 * before Aaron actually gets his answer. This schedules one additional,
 * precise in-process attempt for the exact moment the current state expects
 * Claude back, dynamically importing emmy-scheduler.js to avoid a circular
 * import (that module imports getClaudeLimit from this one already).
 *
 * Deliberately NOT a replacement for the 15min poll: expiryFromHint's own
 * doc comment already documents reset-time estimates being wrong in
 * practice (07.10., Abo 1 still refused for several minutes past a reported
 * reset) — if this fires and Claude is still actually limited, the normal
 * poll remains the fallback that eventually gets there regardless.
 */
let pendingPreciseCheck: ReturnType<typeof setTimeout> | null = null;
const MAX_SETTIMEOUT_DELAY_MS = 24 * 3_600_000; // Node's setTimeout is unreliable well past this; MAX_TTL_MS (8h) never gets close, just a sanity cap.

function schedulePreciseResumeCheck(expiresAtMs: number): void {
  if (pendingPreciseCheck) clearTimeout(pendingPreciseCheck);
  const delayMs = Math.min(Math.max(0, expiresAtMs - Date.now()) + 2_000, MAX_SETTIMEOUT_DELAY_MS);
  pendingPreciseCheck = setTimeout(() => {
    pendingPreciseCheck = null;
    void import("./emmy-scheduler.js")
      .then(({ runClaudeLimitResumeTick }) => runClaudeLimitResumeTick())
      .catch((err) => console.error(`[claude-limit-state] precise resume check failed: ${(err as Error).message}`));
  }, delayMs);
}

/**
 * Re-establishes the precise check after a restart (an in-memory setTimeout
 * does not survive one) — same "state lives on disk, re-armed on startup"
 * shape as runInterruptedDispatchResumeTick. Call once from index.ts.
 */
export async function restorePendingResumeCheckOnStartup(): Promise<void> {
  const current = await getClaudeLimit();
  if (current.limited && current.expiresAt) schedulePreciseResumeCheck(Date.parse(current.expiresAt));
}

// chatId -> model id the dispatch asked the gateway for (in-memory: only turns
// this process started are ever correlated, same as emmy-activity.ts).
const asked = new Map<string, string | undefined>();

let loaded = false;
async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(await readFile(FILE, "utf8")) as Partial<ClaudeLimitState>;
    if (parsed && typeof parsed.limited === "boolean") {
      state = {
        limited: parsed.limited,
        since: typeof parsed.since === "string" ? parsed.since : null,
        resetHint: typeof parsed.resetHint === "string" ? parsed.resetHint : null,
        expiresAt: typeof parsed.expiresAt === "string" ? parsed.expiresAt : null,
        perAboHints: Array.isArray(parsed.perAboHints) ? parsed.perAboHints : undefined,
      };
    }
  } catch {
    /* missing/unreadable — starts clear */
  }
}

async function persist(): Promise<void> {
  try {
    await mkdir(path.dirname(FILE), { recursive: true });
    await writeFile(FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    /* best-effort: the banner is not worth failing a turn over */
  }
}

/**
 * Rough parse of a reset hint ("14:30", "in 2h", "resets in 45 minutes", or
 * Claude's own "resets 1pm (Europe/Berlin)" / "resets 1:30pm") into an
 * absolute expiry. Clock times are read in the server's local zone, which is
 * Europe/Berlin — the same zone Claude names in its limit message.
 */
export function expiryFromHint(hint: string | undefined): number {
  const now = Date.now();
  if (!hint) return now + DEFAULT_TTL_MS;
  const h = hint.toLowerCase();

  const rel = h.match(/(\d+)\s*(min|minute|minuten|m\b|h\b|hour|hours|stunde|stunden)/);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2];
    const ms = /^m(in)?/.test(unit) || unit.startsWith("minute") || unit.startsWith("minuten") ? n * 60_000 : n * 3_600_000;
    return Math.min(now + Math.max(ms, 60_000) + 60_000, now + MAX_TTL_MS);
  }

  const ampm = h.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/);
  if (ampm) {
    let hours = Number(ampm[1]) % 12;
    if (ampm[3] === "pm") hours += 12;
    const target = new Date();
    target.setHours(hours, Number(ampm[2] ?? 0), 0, 0);
    return expiryFromClock(target.getTime(), now);
  }

  const clock = h.match(/\b(\d{1,2}):(\d{2})\b/);
  if (clock) {
    const target = new Date();
    target.setHours(Number(clock[1]), Number(clock[2]), 0, 0);
    return expiryFromClock(target.getTime(), now);
  }

  return now + DEFAULT_TTL_MS;
}

/**
 * A reset clock time that already passed today is ambiguous: Claude keeps
 * answering "resets 9am" for a few minutes after a 9am reset (seen 07.10.,
 * Abo 1 still refused at 09:10, worked at 09:14), but a weekly limit that
 * resets tomorrow 9am reads the same. Treating it as "tomorrow" locked a
 * freshly-reset Abo out for the 8h cap — so retry soon instead; a real
 * tomorrow-limit just costs one quick refusal per retry.
 */
const RECENTLY_PASSED_MS = 3 * 3_600_000;
const RECHECK_SOON_MS = 10 * 60_000;

function expiryFromClock(target: number, now: number): number {
  if (target <= now && now - target < RECENTLY_PASSED_MS) return now + RECHECK_SOON_MS;
  const t = target <= now ? target + 24 * 3_600_000 : target; // passed long ago -> tomorrow
  return Math.min(t + 60_000, now + MAX_TTL_MS);
}

/** Called by the dispatch right after it hands a general/instant turn to the gateway. */
export async function noteTurnDispatched(chatId: string, requestedModelId: string | undefined): Promise<void> {
  await ensureLoaded();
  asked.set(chatId, requestedModelId);
}

/**
 * Called from /api/emmy/inbound when a turn reports its answering model. Updates
 * the Claude-limit state from the asked-vs-answered comparison.
 */
export async function noteAnsweredModel(
  chatId: string,
  answeredModelId: string | undefined,
  resetHint?: string,
): Promise<void> {
  await ensureLoaded();
  const requested = asked.get(chatId);
  asked.delete(chatId);
  if (!answeredModelId) return;

  const askedClaude = isClaudeModelId(requested);
  const gotClaude = isClaudeModelId(answeredModelId);

  if (askedClaude && !gotClaude) {
    const now = new Date();
    const expiresAtMs = expiryFromHint(resetHint ?? state.resetHint ?? undefined);
    state = {
      limited: true,
      since: state.limited && state.since ? state.since : now.toISOString(),
      resetHint: resetHint ?? state.resetHint,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    await persist();
    schedulePreciseResumeCheck(expiresAtMs);
    return;
  }

  if (gotClaude && state.limited) {
    state = { ...CLEAR };
    await persist();
  }
}

/** Current state, with auto-expiry applied. Safe to call often (cached in memory). */
export async function getClaudeLimit(): Promise<ClaudeLimitState> {
  await ensureLoaded();
  if (state.limited && state.expiresAt && Date.parse(state.expiresAt) <= Date.now()) {
    state = { ...CLEAR };
    void persist();
  }
  return state;
}

/** Sync view for hot paths that have already awaited getClaudeLimit()/ensureLoaded() this request. */
export function getClaudeLimitSync(): ClaudeLimitState {
  if (state.limited && state.expiresAt && Date.parse(state.expiresAt) <= Date.now()) {
    state = { ...CLEAR };
    void persist();
  }
  return state;
}

/**
 * General chat: both subscriptions stopped answering (rate limit and/or a
 * broken login). `expiresAtMs` is when the earlier of the two is expected
 * back — the resume tick probes again from then on. `perAboHints` keeps each
 * Abo's own reason/reset time so the "both down" banner can report them
 * individually instead of collapsing to one combined guess.
 */
export async function markBothClaudeAbosLimited(perAboHints: PerAboLimitHint[], expiresAtMs: number): Promise<void> {
  await ensureLoaded();
  state = {
    limited: true,
    since: state.limited && state.since ? state.since : new Date().toISOString(),
    // Skip auth-error hints here: those are full error sentences (e.g.
    // "Failed to authenticate. API Error: 401 OAuth access token has been
    // revoked."), not a reset time — /api/system/models surfaces this
    // verbatim and both web UI spots (EmmyChatApp, ModelStatusWidget) format
    // it as "wieder ab <resetHint>", which reads nonsensically for an error
    // sentence. general-chat-turn.ts's own bothLimitedNote() already handles
    // the auth case with its own wording; this is only the /api/system/models
    // field.
    resetHint: perAboHints.find((h) => h.hint && !isAuthError(new Error(h.hint)))?.hint ?? null,
    expiresAt: new Date(expiresAtMs).toISOString(),
    perAboHints,
  };
  await persist();
  schedulePreciseResumeCheck(expiresAtMs);
}

/** A Claude subscription just answered — whatever limit was recorded is over. */
export async function clearClaudeLimit(): Promise<void> {
  await ensureLoaded();
  if (!state.limited) return;
  state = { ...CLEAR };
  await persist();
  if (pendingPreciseCheck) {
    clearTimeout(pendingPreciseCheck);
    pendingPreciseCheck = null;
  }
}
