import { readFile } from "node:fs/promises";
import path from "node:path";

/**
 * Deterministic model routing for the Overlay chat (Roadmap 5 — replaces the
 * per-turn guessing / the interim manual model picker).
 *
 * A fixed catalog decides which model handles which kind of turn. The only
 * runtime decision left is "which tier is this message" — kept low-error with
 * simple, explainable heuristics (length, code fences, keyword lists,
 * first-message-vs-follow-up). Everything model-related after that is a table
 * lookup, so behaviour is predictable and Aaron can retune it by editing one
 * file (data/model-routing.json) without a rebuild.
 *
 * Scope: the general chat and "instant" task chats. Research and recurring
 * chats keep their own dedicated models (EMMY_RESEARCH_* / EMMY_RECURRING_* in
 * .env) and are NOT routed here.
 */

export type ChatTier = "smalltalk" | "conversation_open" | "conversation_follow" | "heavy";

interface RoutingCatalog {
  /** Short name -> gateway model id. Tier entries may use either a short name or a raw id. */
  models: Record<string, string>;
  tiers: Record<ChatTier, { model: string; fallbacks: string[] }>;
  escalation: {
    /** A follow-up containing one of these pushes the turn up to "heavy" (redo with the strong model). */
    correctionKeywords: string[];
    /** Any of these in the message forces "heavy" regardless of length. */
    heavyKeywords: string[];
    /** A first message longer than this is treated as a substantial framing question -> at least conversation_open, over 1.5x -> heavy. */
    longCharThreshold: number;
    /** A message shorter than this with a greeting/ack shape is "smalltalk". */
    smalltalkMaxChars: number;
  };
  whenClaudeLimited: {
    /** Model conversation tiers drop to while both Claude accounts are rate-limited. */
    conversationModel: string;
    /** What a "heavy" turn does while Claude is limited. "plan-only": Gemini drafts an approach, no code, implementation waits for Claude. */
    heavyBehavior: "plan-only" | "gemini" | "block";
  };
}

const DEFAULT_CATALOG: RoutingCatalog = {
  models: {
    FLASH: "google/gemini-3.5-flash",
    HAIKU: "anthropic/claude-haiku-4-5",
    SONNET: "anthropic/claude-sonnet-5",
    SONNET_B: "claude-cli2/claude-sonnet-5",
    OPUS: "anthropic/claude-opus-5-5",
    OPUS_B: "claude-cli2/claude-opus-5-5",
  },
  tiers: {
    smalltalk: { model: "FLASH", fallbacks: [] },
    conversation_open: { model: "SONNET", fallbacks: ["SONNET_B"] },
    conversation_follow: { model: "HAIKU", fallbacks: ["SONNET_B"] },
    heavy: { model: "SONNET", fallbacks: ["SONNET_B"] },
  },
  escalation: {
    correctionKeywords: [
      "das ist falsch",
      "stimmt nicht",
      "stimmt so nicht",
      "denk nochmal",
      "denk noch mal",
      "nochmal nachdenken",
      "noch mal nachdenken",
      "genauer",
      "ausführlicher",
      "ausfuehrlicher",
      "mehr details",
      "quelle?",
      "belege das",
      "beleg das",
    ],
    heavyKeywords: [
      "finanz",
      "depot",
      "aktie",
      "broker",
      "portfolio",
      " etf",
      "steuer",
      "kelly",
      "sicherheit",
      "passwort",
      "credential",
      "vertrag",
      "rechtlich",
      "gesetz",
      "dsgvo",
      "architektur",
      "refactor",
      "migration",
      "datenbank",
      "schema",
      "deadlock",
      "race condition",
    ],
    longCharThreshold: 600,
    smalltalkMaxChars: 80,
  },
  whenClaudeLimited: {
    conversationModel: "FLASH",
    heavyBehavior: "plan-only",
  },
};

const CATALOG_PATH = path.join(process.cwd(), "data", "model-routing.json");
const CACHE_MS = 10_000;
let cache: { at: number; value: RoutingCatalog } | null = null;

function mergeCatalog(base: RoutingCatalog, over: unknown): RoutingCatalog {
  if (!over || typeof over !== "object") return base;
  const o = over as Partial<RoutingCatalog>;
  return {
    models: { ...base.models, ...(o.models ?? {}) },
    tiers: {
      smalltalk: { ...base.tiers.smalltalk, ...(o.tiers?.smalltalk ?? {}) },
      conversation_open: { ...base.tiers.conversation_open, ...(o.tiers?.conversation_open ?? {}) },
      conversation_follow: { ...base.tiers.conversation_follow, ...(o.tiers?.conversation_follow ?? {}) },
      heavy: { ...base.tiers.heavy, ...(o.tiers?.heavy ?? {}) },
    },
    escalation: { ...base.escalation, ...(o.escalation ?? {}) },
    whenClaudeLimited: { ...base.whenClaudeLimited, ...(o.whenClaudeLimited ?? {}) },
  };
}

/** The active catalog: baked-in defaults with data/model-routing.json layered on top when present. */
export async function loadRoutingCatalog(): Promise<RoutingCatalog> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  let value = DEFAULT_CATALOG;
  try {
    value = mergeCatalog(DEFAULT_CATALOG, JSON.parse(await readFile(CATALOG_PATH, "utf8")));
  } catch {
    // missing or unparseable — defaults stand
  }
  cache = { at: Date.now(), value };
  return value;
}

/** The default catalog as JSON, for seeding data/model-routing.json so it's discoverable/editable. */
export function defaultRoutingCatalogJson(): string {
  return JSON.stringify(DEFAULT_CATALOG, null, 2) + "\n";
}

export function isClaudeModelId(id: string | undefined | null): boolean {
  return !!id && /claude|anthropic/i.test(id);
}

/** Resolves a tier entry's short name (or raw id) to a concrete gateway model id. */
function resolveModel(catalog: RoutingCatalog, nameOrId: string): string {
  return catalog.models[nameOrId] ?? nameOrId;
}

export interface ChatTurnInput {
  text: string;
  isFirstMessage: boolean;
  hasAttachments: boolean;
}

const GREETING_RE =
  /^\s*(hi|hey+|hallo|halli|moin|servus|na+|yo|jo|guten\s+(morgen|tag|abend)|danke|thx|thanks|passt|alles\s+klar|ok(ay)?|top|super|nice|👍|🙏)\b/i;

/** Which tier a chat message falls into. Pure + deterministic — see the catalog's escalation block. */
export function classifyChatTurn(input: ChatTurnInput, catalog: RoutingCatalog): ChatTier {
  const text = input.text ?? "";
  const t = text.toLowerCase();
  const esc = catalog.escalation;
  const hasCodeFence = text.includes("```");
  const hitsHeavy = esc.heavyKeywords.some((k) => t.includes(k));
  const hitsCorrection = esc.correctionKeywords.some((k) => t.includes(k));
  const veryLong = text.length > esc.longCharThreshold;

  if (hasCodeFence || hitsHeavy || hitsCorrection || veryLong) return "heavy";

  const looksSmalltalk =
    text.length <= esc.smalltalkMaxChars &&
    !input.hasAttachments &&
    (GREETING_RE.test(text) || !/[a-zäöüß0-9]/i.test(text));

  if (looksSmalltalk) return "smalltalk";
  return input.isFirstMessage ? "conversation_open" : "conversation_follow";
}

export interface ResolvedChatRouting {
  tier: ChatTier;
  /** Concrete gateway model id to run the turn on, or undefined to leave the gateway default. */
  model: string | undefined;
  /** Ordered fallback model ids for the Overlay-side hook retry (empty while Claude is limited). */
  fallbacks: (string | undefined)[];
  /** True when the turn should draft an approach only (no code) because Claude is limited — see whenClaudeLimited.heavyBehavior. */
  planOnly: boolean;
}

/**
 * The full routing decision for one general/instant chat turn: tier -> model +
 * fallbacks from the catalog, then adjusted for the current Claude-limit state.
 */
export async function resolveChatRouting(
  input: ChatTurnInput,
  opts: { claudeLimited: boolean },
): Promise<ResolvedChatRouting> {
  const catalog = await loadRoutingCatalog();
  const tier = classifyChatTurn(input, catalog);
  const route = catalog.tiers[tier];
  let model: string | undefined = resolveModel(catalog, route.model);
  let fallbacks: (string | undefined)[] = route.fallbacks.map((f) => resolveModel(catalog, f));
  let planOnly = false;

  if (opts.claudeLimited && isClaudeModelId(model)) {
    if (tier === "heavy" && catalog.whenClaudeLimited.heavyBehavior === "plan-only") {
      model = resolveModel(catalog, catalog.whenClaudeLimited.conversationModel);
      fallbacks = [];
      planOnly = true;
    } else if (tier === "heavy" && catalog.whenClaudeLimited.heavyBehavior === "block") {
      // Caller decides what "block" means; signalled by keeping the Claude model
      // with an empty fallback chain and planOnly=false. In practice Overlay
      // treats this identically to plan-only for now (no hard block wired).
      fallbacks = [];
    } else {
      model = resolveModel(catalog, catalog.whenClaudeLimited.conversationModel);
      fallbacks = [];
    }
  }

  return { tier, model, fallbacks, planOnly };
}
