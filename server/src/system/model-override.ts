import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * Manual model override for the Overlay chat (Roadmap 5, interim solution).
 *
 * When set, the default/general chat lane uses this model instead of the
 * gateway default + fallback chain. Research and recurring lanes are NOT
 * affected — those keep their own configured models. This is a stopgap until
 * the automatic weekly-limit failover is verified working; Aaron picks the
 * model he wants from the sidebar "Modelle" widget.
 *
 * Persisted so it survives an Overlay restart. Cleared by picking "Automatisch".
 */

const STORE_PATH = path.join(process.cwd(), "data", "model-override.json");

// Only these can be chosen from the UI — must exist in the gateway's
// agents.defaults.models map (~/.openclaw/openclaw.json).
export const PICKABLE_MODELS = [
  "anthropic/claude-opus-5-5",
  "claude-cli2/claude-opus-5-5",
  // Kept so a pick stored before 2026-11-15 stays valid — for the two Abos
  // only the provider matters (which Abo goes first), the model comes from
  // ABO_MODELS in emmy/abo-state.ts.
  "anthropic/claude-sonnet-5",
  "claude-cli2/claude-sonnet-5",
  "anthropic/claude-haiku-4-5",
  "google/gemini-3.7-flash",
  "google/gemini-3.1-pro-preview",
] as const;

let cache: { at: number; value: string | null } | null = null;
const CACHE_MS = 5_000;

export async function getModelOverride(): Promise<string | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  let value: string | null = null;
  try {
    const parsed = JSON.parse(await readFile(STORE_PATH, "utf8")) as { model?: unknown };
    if (typeof parsed.model === "string" && (PICKABLE_MODELS as readonly string[]).includes(parsed.model)) {
      value = parsed.model;
    }
  } catch {
    value = null;
  }
  cache = { at: Date.now(), value };
  return value;
}

export async function setModelOverride(model: string | null): Promise<void> {
  if (model !== null && !(PICKABLE_MODELS as readonly string[]).includes(model)) {
    throw new Error(`model not in allowlist: ${model}`);
  }
  await mkdir(path.dirname(STORE_PATH), { recursive: true });
  await writeFile(STORE_PATH, JSON.stringify({ model }, null, 2) + "\n", "utf8");
  cache = { at: Date.now(), value: model };
}
