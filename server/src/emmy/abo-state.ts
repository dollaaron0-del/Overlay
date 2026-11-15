import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * Per-subscription bookkeeping for the general chat's two Claude "Abos"
 * (see general-chat-turn.ts):
 *
 * - which Abo is currently at its rate limit, and until when (so a known-
 *   limited Abo isn't asked first again and the widget can say so);
 * - which Abo answered last (widget + "Abo 2 hat übernommen" note);
 * - per chat, up to which message each Abo has actually seen the
 *   conversation. Each Abo runs its own Claude CLI session, and OpenClaw
 *   2026.7.1 doesn't carry the conversation over when the other one takes
 *   the turn — so on a switch the Overlay has to hand over what was missed.
 *
 * Persisted to data/abo-state.json so a restart doesn't forget a limit or
 * make the next switch lose context.
 */

export type AboId = 1 | 2;

/**
 * Gateway model ids the Overlay chat requests per Abo (same models as
 * model-routing.json OPUS / OPUS_B). Opus since 2026-11-15 (Aaron: the
 * Overlay chat is where code gets worked on -> Opus; pure writing channels
 * like WhatsApp stay on Sonnet, set in the Gateway's channels.modelByChannel).
 */
export const ABO_MODELS: Record<AboId, string> = {
  1: "anthropic/claude-opus-5-5",
  2: "claude-cli2/claude-opus-5-5",
};

/** Maps any model id (requested or reported by the Gateway) to its Abo; undefined for non-Claude-subscription models. */
export function aboOfModel(model: string | undefined | null): AboId | undefined {
  if (!model) return undefined;
  const provider = model.includes("/") ? model.split("/")[0] : "";
  if (provider === "claude-cli2") return 2;
  if (provider === "anthropic" || provider === "claude-cli") return 1;
  return undefined;
}

export function otherAbo(abo: AboId): AboId {
  return abo === 1 ? 2 : 1;
}

interface AboLimit {
  /** ISO time the Abo is expected back. */
  until: string;
  /** Raw reset hint from Claude's limit message, e.g. "resets 1pm (Europe/Berlin)". */
  hint: string | null;
}

interface AboStateFile {
  limits: Partial<Record<AboId, AboLimit>>;
  lastAnswered: { abo: AboId; model: string; at: string } | null;
  /** chatId -> Abo -> ISO `at` of the newest message that Abo has seen in its own session. */
  seen: Record<string, Partial<Record<AboId, string>>>;
}

const FILE = path.join(process.cwd(), "data", "abo-state.json");
let state: AboStateFile = { limits: {}, lastAnswered: null, seen: {} };
let loaded = false;

async function ensureLoaded(): Promise<void> {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(await readFile(FILE, "utf8")) as Partial<AboStateFile>;
    state = {
      limits: parsed.limits ?? {},
      lastAnswered: parsed.lastAnswered ?? null,
      seen: parsed.seen ?? {},
    };
  } catch {
    /* missing/unreadable — start clean */
  }
}

async function persist(): Promise<void> {
  try {
    await mkdir(path.dirname(FILE), { recursive: true });
    await writeFile(FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
  } catch {
    /* best-effort — never fail a chat turn over bookkeeping */
  }
}

/** Active limit for `abo`, or null (expired limits are dropped). */
export async function getAboLimit(abo: AboId): Promise<AboLimit | null> {
  await ensureLoaded();
  const limit = state.limits[abo];
  if (!limit) return null;
  if (Date.parse(limit.until) <= Date.now()) {
    delete state.limits[abo];
    void persist();
    return null;
  }
  return limit;
}

export async function markAboLimited(abo: AboId, untilMs: number, hint: string | null): Promise<void> {
  await ensureLoaded();
  state.limits[abo] = { until: new Date(untilMs).toISOString(), hint };
  await persist();
}

export async function noteAboAnswered(abo: AboId, model: string, chatId: string, seenUpTo: string): Promise<void> {
  await ensureLoaded();
  delete state.limits[abo];
  state.lastAnswered = { abo, model, at: new Date().toISOString() };
  state.seen[chatId] = { ...state.seen[chatId], [abo]: seenUpTo };
  await persist();
}

export async function getLastAnsweredAbo(): Promise<AboStateFile["lastAnswered"]> {
  await ensureLoaded();
  return state.lastAnswered;
}

/** ISO `at` of the newest message `abo` has seen in `chatId`, or undefined if unknown. */
export async function getAboSeen(chatId: string, abo: AboId): Promise<string | undefined> {
  await ensureLoaded();
  return state.seen[chatId]?.[abo];
}

/** Conversation was reset (/new): both Abos start from scratch, nothing to hand over. */
export async function forgetAboSeen(chatId: string): Promise<void> {
  await ensureLoaded();
  if (!state.seen[chatId]) return;
  delete state.seen[chatId];
  await persist();
}

/** For tests: drop in-memory state so the next call reloads from disk. */
export function resetAboStateCacheForTests(): void {
  loaded = false;
  state = { limits: {}, lastAnswered: null, seen: {} };
}
