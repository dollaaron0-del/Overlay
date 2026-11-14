import type { EmmyPulse } from "@overlay/shared";
import { hasActiveGatewayRun } from "../openclaw/openclaw-session-status.js";
import { fetchSessionSteps } from "../openclaw/openclaw-session-pulse.js";
import { listActivities, setPulse } from "./emmy-activity.js";
import { sessionKeyFor } from "./emmy-turn-message.js";

/**
 * Live pulse for every chat Emmy is currently marked busy in: what the turn
 * is doing right now and when it last did anything, read from the Gateway
 * (see openclaw-session-pulse.ts for why "running" alone isn't enough).
 *
 * One poller for all dispatch paths (chat/completions, hooks, scheduler)
 * instead of hooking each one: it simply follows emmy-activity's list, so a
 * path added later is covered without remembering to wire it up.
 *
 * It only ever attaches `pulse` to an existing activity. It never creates or
 * clears one, never touches `note` (Emmy's own progress pings must stay
 * readable) and never refreshes `updatedAt` — the stale sweep keeps measuring
 * from the last real event, so a hung turn still goes stale on schedule.
 */
const POLL_MS = 10_000;
let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;

/** Tool-call ids seen per chat for the current turn, so the UI can show "Schritt 7". */
const seen = new Map<string, { since: string; ids: Set<string> }>();

async function pulseFor(chatId: string, since: string): Promise<EmmyPulse> {
  const sessionKey = sessionKeyFor(chatId);
  const [running, steps] = await Promise.all([
    hasActiveGatewayRun(sessionKey),
    fetchSessionSteps(sessionKey, Date.parse(since) - 2_000),
  ]);

  let counter = seen.get(chatId);
  if (!counter || counter.since !== since) {
    counter = { since, ids: new Set() };
    seen.set(chatId, counter);
  }
  for (const step of steps ?? []) if (step.isTool) counter.ids.add(step.id);

  const last = steps?.[steps.length - 1];
  return {
    checkedAt: new Date().toISOString(),
    // Both lookups failed -> we know nothing; say so instead of guessing.
    reachable: running !== undefined || steps !== undefined,
    running,
    lastStepAt: last ? new Date(last.at).toISOString() : undefined,
    step: last?.label,
    stepRunning: last?.running,
    steps: counter.ids.size || undefined,
  };
}

export async function runPulseTick(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const active = listActivities();
    const activeIds = new Set(active.map((a) => a.chatId));
    for (const chatId of seen.keys()) if (!activeIds.has(chatId)) seen.delete(chatId);
    await Promise.all(
      active.map(async (activity) => {
        try {
          setPulse(activity.chatId, activity.since, await pulseFor(activity.chatId, activity.since));
        } catch (err) {
          console.error(`[emmy-pulse] pulse for chat ${activity.chatId} failed: ${(err as Error).message}`);
        }
      }),
    );
  } finally {
    busy = false;
  }
}

/** Idempotent. The tick is a no-op while nothing is busy, so this just runs for the process lifetime. */
export function startPulsePoller(): void {
  if (timer) return;
  timer = setInterval(() => void runPulseTick(), POLL_MS);
  timer.unref?.();
}

/** Test seam. */
export function resetPulseForTests(): void {
  if (timer) clearInterval(timer);
  timer = null;
  busy = false;
  seen.clear();
}
