import type { EmmyCategory } from "@overlay/shared";

/**
 * Sorts a new task chat into one of the three ways Aaron works with Emmy:
 *
 *   1. "instant"   — kurz, sofort erledigen
 *   2. "research"  — tiefere Recherche in einem Zeitfenster (-> dueAt)
 *   3. "recurring" — wiederkehrender Check einer Aufgabe (-> intervalHours)
 *
 * Deliberately a local keyword/date heuristic rather than an LLM call: it runs
 * on every chat creation and every first message, must be instant, must work
 * with Ollama down, and must be testable. It is only ever a first guess —
 * Emmy can correct it through /api/emmy/inbound and Aaron can override it in
 * the UI (which pins the category as "manual" so nothing re-guesses it).
 */

/** A monitoring verb with no cadence given ("behalte X im Auge") checks once a day. */
export const DEFAULT_INTERVAL_HOURS = 24;
/** Research with no deadline in the text gets a one-week window. */
export const DEFAULT_RESEARCH_WINDOW_HOURS = 24 * 7;

/**
 * The only enforced floor before a research chat's first summary is accepted
 * as ending the deep-research phase (see emmy-inbound.routes.ts) — a sanity
 * check against a five-second non-answer, nothing more. The task's own
 * stated window (dueAt) is a deadline to be done by, not a target to fill:
 * genuine completion (further sources/time wouldn't add value) is valid at
 * any point before it, so there is deliberately no window-derived padding
 * floor here anymore (there used to be one; Aaron pointed out it forced
 * padding on tasks that were legitimately done early, e.g. a single named
 * source running dry — see memory/overlay-research-source-bound.md).
 *
 * 2026-09-01: was 10 — but a real, well-sourced, multi-thousand-character
 * report from a fast orchestrator (Haiku) legitimately lands in 2-3 minutes,
 * which a 10-minute floor rejected as "too early". Each rejection fires a
 * nudge turn on the SAME session while the finishing turn's session hasn't
 * fully released yet (CronSessionLifecycleClaimError), and each nudge turn
 * — built from just the bare nudge string, no history — tends to just
 * re-answer near-instantly with something close to the same report, so the
 * cycle repeats: duplicate report posts piling up in the chat instead of one
 * clean answer. 1 minute is still a real backstop against a literal
 * five-second non-answer, without punishing a genuinely fast good answer.
 */
export const MIN_RESEARCH_FLOOR_MINUTES = 1;

export interface EmmyClassification {
  category: EmmyCategory;
  /** Only set for "research". */
  dueAt?: string;
  /** Only set for "recurring". */
  intervalHours?: number;
}

const WEEKDAYS: Record<string, number> = {
  sonntag: 0,
  montag: 1,
  dienstag: 2,
  mittwoch: 3,
  donnerstag: 4,
  freitag: 5,
  samstag: 6,
  sonnabend: 6,
};

// Umlauts are non-word characters, so \b before "ü"/"ä"/"ö" never matches —
// those stems are matched as plain substrings instead.
const MONITOR_HINTS = [
  /überwach|ueberwach/,
  /beobachte/,
  // Verb-first ("behalte X im Auge") and verb-last ("X im Auge behalten") both occur.
  /\bim auge\b/,
  /\bim blick\b/,
  // Not a bare "Monitor" — that is a screen, not a job ("Kabel für den Monitor").
  /\bmonitoring\b/,
  /\bregelmä(ß|ss)ig/,
  /wiederkehrend/,
  /\bimmer wieder\b/,
  /\blaufend (prüfen|pruefen|checken|kontrollieren)/,
  /\bmeld dich, (wenn|sobald)\b/,
  /\bsag bescheid, (wenn|sobald)\b/,
];

const RESEARCH_HINTS = [
  /recherch/,
  /\bresearch/,
  /analysier|\banalyse\b|analysiere/,
  /vergleich/,
  /evaluier/,
  /untersuch/,
  /\bfind(e|)? (heraus|raus)\b/,
  /\bmarkt(übersicht|uebersicht|analyse|studie)?\b/,
  /\bstudie\b/,
  /\bdossier\b/,
  /\bkonzept\b/,
  /ausarbeit/,
  /\btiefe(r|re|n)? (recherche|analyse|blick)\b/,
  /\bdeep.?dive\b/,
  /(überblick|ueberblick)/,
  /\bbericht\b|\breport\b/,
  /\bpro und (contra|kontra)\b/,
  /\boptionen\b|\bmöglichkeiten\b|\bmoeglichkeiten\b/,
  /\bhintergr(und|ünde|uende)/,
  /\blies dich ein\b|einarbeit/,
  /\brecherchier/,
  /\bzusammenfass|\bfass .* zusammen\b/,
];

/**
 * Required for "research", not just an override of the question guard below:
 * Aaron's own stated rule (2026-09-13, sixth incident of the day) is that
 * research triggers ONLY on an explicit go-ahead ("starte eine Recherche
 * dazu"), never on a bare mention of the word. Every fix so far added one
 * more exclusion regex for one more way of mentioning "Recherche" without
 * ordering it (a stray keyword, a question, a complaint, a rule statement,
 * a passive "wird getriggert") — pure whack-a-mole, each new phrasing found
 * a gap the others didn't cover. Requiring this list as a positive match
 * (see classifyTask) instead of just a question-guard override flips the
 * default from "research unless excluded" to "instant unless explicitly
 * ordered", closing the whole class of bare-mention gaps at once instead of
 * one regex at a time.
 */
const RESEARCH_GO_AHEAD = [
  /\bfang\w*\s*(mal\s*)?an\b/,
  /\bleg\w*\s*los\b/,
  // 2026-09-14: "start" only as an imperative. The old /\bstart(e|et|en)?\b/
  // also matched the infinitive and participle, so Aaron describing the bug
  // ("...dann fängst du direkt an eine zu starten") counted as a go-ahead and
  // triggered the very research he was complaining about — incident #6.
  // Only "starte" counts: Aaron addresses her in the du-form, so "startet" is
  // third person ("...dass eine Analyse startet") far more often than an
  // imperative plural, and "starten"/"gestartet" are descriptions too.
  /\bstarte\b/,
  /^(ja[,.]?\s*)?(mach|recherchier|analysier|untersuch|vergleich)\w*\b/,
];

/**
 * 2026-09-14: "Macht eine tiefe Recherche zu Steuern Sinn?" asks whether the
 * research is worth doing — it is a request for an opinion, not an order.
 * The sentence-initial "Macht" matched RESEARCH_GO_AHEAD, which in turn
 * disarmed isQuestionWithoutGoAhead, so the question started the very
 * research it was asking about. Whether-it-is-worth-it questions are always
 * advice, never an assignment, no matter how they open.
 */
const WORTHWHILE_QUESTION_HINTS = [
  /\b(sinn|sinnvoll|zweckm(ä|ae)(ß|ss)ig)\b/,
  /\blohn(t|en|end)\b/,
  /\bbringt (das|es|dir|uns)\b/,
  /\bw(ä|ae)re es (gut|sinnvoll|besser|klug)\b/,
  /\bh(ä|ae)ltst du\b/,
  /\bwas (meinst|denkst|h(ä|ae)ltst) du\b/,
];

/**
 * Unmistakable orders. These stay valid even inside a question ("Ja fang mal
 * an und würde es Sinn ergeben, eine tiefe Recherche zu machen?"): Aaron said
 * go, the trailing question mark is just how he phrased the rest.
 * The sentence-initial "mach/recherchier/…" pattern is deliberately NOT in
 * here — that is the ambiguous one, since German "Macht X Sinn?" opens
 * exactly like the imperative "Mach X".
 */
const RESEARCH_GO_AHEAD_STRONG = [/\bfang\w*\s*(mal\s*)?an\b/, /\bleg\w*\s*los\b/, /\bstarte\b/];

function isWorthwhileQuestion(normalized: string): boolean {
  if (!normalized.trim().endsWith("?")) return false;
  // An explicit order outranks the question form.
  if (matchesAny(normalized, RESEARCH_GO_AHEAD_STRONG)) return false;
  return matchesAny(normalized, WORTHWHILE_QUESTION_HINTS);
}

/**
 * 2026-09-13: a bare question that merely mentions "Recherche" ("Können wir
 * ... kalibrieren?", "hast du das schon durchdrungen? oder sollten wir
 * eine ... Recherche machen?") isn't an instruction — it's Aaron thinking
 * out loud or checking in on earlier work — but RESEARCH_HINTS still lit up
 * on the keyword and spun off a whole task chat with a clarifying gate he
 * had no real answer for. Twice now (see memory/emmy-deep-research-flow.md).
 * A trailing "?" without an explicit go-ahead falls through to a normal
 * "instant" turn instead.
 */
function isQuestionWithoutGoAhead(normalized: string): boolean {
  if (!normalized.trim().endsWith("?")) return false;
  return !matchesAny(normalized, RESEARCH_GO_AHEAD);
}

/**
 * 2026-09-13 Abend: Aarons Beschwerde über eine ungewollte Recherche
 * ("Warum machst du schon wieder eine recherche ich habe nie gesagt das du
 * eine starten sollst") hat selbst das Wort "recherche" enthalten, aber kein
 * Fragezeichen — der Fragen-Guard griff nicht, also hat die Beschwerde einen
 * weiteren, dritten Task-Chat ausgelöst. Meta-Kommentare über Emmys eigenes
 * (Fehl-)Verhalten sind nie ein Recherche-Auftrag, unabhängig von Interpunktion.
 *
 * 2026-09-13 22:xx: derselbe Bug ein viertes Mal, diesmal nicht als
 * Beschwerde über die Vergangenheit, sondern als Regel für die Zukunft
 * ("Eine recherche wird erst getrigert wenn ich expliziet sage starte eine
 * recherche dazu und alle fragen beantwortet sind..."). Auch das ist kein
 * Auftrag, sondern eine Aussage ÜBER das Trigger-Verhalten — inklusive eines
 * zitierten Beispielsatzes ("starte eine recherche"), der RESEARCH_GO_AHEAD
 * sonst mit auslösen würde. Zusätzliche Muster für Regel-Aussagen statt
 * Aufträge.
 *
 * 2026-09-13, noch später: fünfter Vorfall am selben Tag ("Wird jetzt eine
 * recherche getriggert"). Passiv-Konstruktionen mit "getriggert"/"ausgelöst"
 * sind Aaron, der das Systemverhalten beobachtet/hinterfragt, nie ein
 * Auftrag — ein echter Auftrag ist immer ein Imperativ ("starte",
 * "recherchier", "fang an"), nie ein "wird ... getriggert/ausgelöst". Das
 * ist jetzt der fünfte Fall (Muster-Erkenntnis in memory/
 * emmy-deep-research-flow.md sah das als Schwelle für einen Umstieg auf
 * Klassifikation statt Regex vor) — hier trotzdem noch ein gezielter Regex,
 * weil das Wort "getriggert" in einem echten Auftrag praktisch nie vorkommt.
 */
const META_COMPLAINT_HINTS = [
  /\b(warum|wieso|weshalb) (machst|startest|f(ä|ae)ngst|hast)\b/,
  /\bnie gesagt\b/,
  /\bhab(e)? (ich )?nie\b/,
  /\bschon wieder\b/,
  /\bst(ä|ae)ndig neue\b/,
  /\bwas ist los mit dir\b/,
  /\berst\b.{0,25}\bwenn ich\b/,
  /\bnur\b.{0,25}\bwenn ich\b/,
  /\bexplizi\w*\s+sag/,
  /\bgetrigger/,
  /\bausgel(ö|oe)st\b/,
  /\bpassiert (das )?(immer noch|schon wieder)\b/,
];

function isMetaComplaint(normalized: string): boolean {
  return matchesAny(normalized, META_COMPLAINT_HINTS);
}

/**
 * Aaron turning down the goal/time-budget question that was asked in place.
 * Without this, "ne lass mal" would be read as the answer and would create the
 * very research task he just declined.
 */
const RESEARCH_DECLINE_HINTS = [
  /^(n(e|ee|ö|oe|ein)|nope|no)\b/,
  /\blass (mal|es|gut|stecken)\b/,
  /\b(doch )?nicht n(ö|oe)tig\b/,
  /\bvergiss('|es| das)?\b/,
  /\bbrauch(e|st)? (ich )?(doch )?nicht\b/,
  /\b(erstmal|erst mal) (nicht|lassen|warten)\b/,
  /\bkeine recherche\b/,
  /\babbrechen\b/,
];

/** True when Aaron declines a pending in-place research clarification. */
export function isResearchDeclined(text: string): boolean {
  return matchesAny(text.toLowerCase().trim(), RESEARCH_DECLINE_HINTS);
}

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}

function endOfDay(date: Date): Date {
  const end = new Date(date);
  end.setHours(23, 59, 59, 999);
  return end;
}

function addDays(from: Date, days: number): Date {
  const next = new Date(from);
  next.setDate(next.getDate() + days);
  return next;
}

/** Hours for "alle N <einheit>"; undefined when the text has no explicit "alle …" cadence. */
function everyNHours(text: string): number | undefined {
  const match = text.match(
    /\balle[nrm]?\s+(\d{1,3})\s*(minuten|minute|min|stunden|stunde|std|tagen|tage|tag|wochen|woche|monaten|monate|monat)\b/,
  );
  if (!match) return undefined;
  const count = Number(match[1]);
  if (count <= 0) return undefined;
  const unit = match[2];
  if (unit.startsWith("min")) return Math.round((count / 60) * 100) / 100;
  if (unit.startsWith("stunde") || unit === "std") return count;
  if (unit.startsWith("tag")) return count * 24;
  if (unit.startsWith("woche")) return count * 24 * 7;
  return count * 24 * 30;
}

const FIXED_CADENCES: { re: RegExp; hours: number }[] = [
  { re: /(stündlich|stuendlich)|\bjede stunde\b/, hours: 1 },
  { re: /(täglich|taeglich)|\bjeden tag\b|\bjeden (morgen|vormittag|mittag|nachmittag|abend)\b/, hours: 24 },
  { re: /(wöchentlich|woechentlich)|\bjede woche\b|\bjeden (montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag)\b/, hours: 24 * 7 },
  { re: /\bmonatlich\b|\bjeden monat\b/, hours: 24 * 30 },
];

/** The cadence a "recurring" task should be checked at, if the text states one. */
export function detectIntervalHours(text: string): number | undefined {
  const explicit = everyNHours(text);
  if (explicit !== undefined) return explicit;
  for (const { re, hours } of FIXED_CADENCES) {
    if (re.test(text)) return hours;
  }
  return undefined;
}

/**
 * The end of the time window stated in the text ("bis Freitag", "in 3 Tagen",
 * "diese Woche", "bis 12.09."). Day-granular windows end at 23:59 local time,
 * hour-granular ones at the exact instant.
 */
export function detectDueAt(text: string, now: Date): Date | undefined {
  const relative = text.match(
    /\b(in|innerhalb von|binnen)\s+(\d{1,3})\s*(minuten|minute|stunden|stunde|std|tagen|tage|tag|wochen|woche|monaten|monate|monat)\b/,
  );
  if (relative) {
    const count = Number(relative[2]);
    const unit = relative[3];
    if (unit.startsWith("min")) return new Date(now.getTime() + count * 60_000);
    if (unit.startsWith("stunde") || unit === "std") return new Date(now.getTime() + count * 3_600_000);
    if (unit.startsWith("tag")) return endOfDay(addDays(now, count));
    if (unit.startsWith("woche")) return endOfDay(addDays(now, count * 7));
    return endOfDay(addDays(now, count * 30));
  }

  // Explicit calendar dates: 12.09., 12.09.2026, 2026-09-12.
  const iso = text.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const parsed = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    if (!Number.isNaN(parsed.getTime())) return endOfDay(parsed);
  }
  const german = text.match(/\b(\d{1,2})\.\s?(\d{1,2})\.(\d{4})?/);
  if (german) {
    const day = Number(german[1]);
    const month = Number(german[2]) - 1;
    const year = german[3] ? Number(german[3]) : now.getFullYear();
    let parsed = new Date(year, month, day);
    // A bare "12.09." that already passed this year means next year.
    if (!german[3] && parsed.getTime() < now.getTime()) parsed = new Date(year + 1, month, day);
    if (!Number.isNaN(parsed.getTime()) && parsed.getMonth() === month) return endOfDay(parsed);
  }

  // "über Nacht" — done by tomorrow morning, not just "sometime tomorrow".
  if (/(über nacht|ueber nacht|\bovernight\b)/.test(text)) {
    const next = addDays(now, 1);
    next.setHours(8, 0, 0, 0);
    return next;
  }
  if (/(übermorgen|uebermorgen)/.test(text)) return endOfDay(addDays(now, 2));
  if (/\bmorgen\b/.test(text) && !/\bjeden morgen\b/.test(text)) return endOfDay(addDays(now, 1));
  if (/\bheute\b|\bbis heute abend\b/.test(text)) {
    // "bis heute 19 Uhr" / "heute um 19.00 Uhr" — honour the stated clock time
    // when it is still ahead of us, instead of snapping to 23:59.
    const clock = text.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*uhr\b/);
    if (clock) {
      const h = Number(clock[1]);
      const m = clock[2] ? Number(clock[2]) : 0;
      if (h < 24 && m < 60) {
        const at = new Date(now);
        at.setHours(h, m, 0, 0);
        if (at.getTime() > now.getTime()) return at;
      }
    }
    return endOfDay(now);
  }
  if (/(nächste|naechste|kommende) woche/.test(text)) {
    // End of next week: the Sunday after the coming one.
    const toSunday = (7 - now.getDay()) % 7;
    return endOfDay(addDays(now, toSunday + 7));
  }
  if (/\bdiese woche\b|\bbis (zum )?wochenende\b/.test(text)) {
    const toSunday = (7 - now.getDay()) % 7;
    return endOfDay(addDays(now, toSunday === 0 ? 0 : toSunday));
  }
  if (/\b(bis )?(zum )?(ende des monats|monatsende)\b/.test(text)) {
    return endOfDay(new Date(now.getFullYear(), now.getMonth() + 1, 0));
  }

  // "bis Freitag" / "am Freitag" — the next occurrence, today included.
  const weekday = text.match(
    /\b(bis|am|bis zum|nächsten|naechsten|kommenden)\s+(montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonnabend|sonntag)\b/,
  );
  if (weekday) {
    const target = WEEKDAYS[weekday[2]];
    const delta = (target - now.getDay() + 7) % 7;
    return endOfDay(addDays(now, delta));
  }
  return undefined;
}

/**
 * Classifies free text (a task title, optionally plus its first message).
 * Recurrence wins over research: "recherchiere jede Woche X" is a repeating
 * check whose single run happens to be research, and treating it as a one-off
 * research task would silently drop the repetition.
 */
export function classifyTask(text: string, now: Date = new Date()): EmmyClassification {
  const normalized = text.toLowerCase();

  const interval = detectIntervalHours(normalized);
  if (interval !== undefined) {
    return { category: "recurring", intervalHours: interval };
  }
  if (matchesAny(normalized, MONITOR_HINTS)) {
    return { category: "recurring", intervalHours: DEFAULT_INTERVAL_HOURS };
  }
  if (
    matchesAny(normalized, RESEARCH_HINTS) &&
    matchesAny(normalized, RESEARCH_GO_AHEAD) &&
    !isQuestionWithoutGoAhead(normalized) &&
    !isWorthwhileQuestion(normalized) &&
    !isMetaComplaint(normalized)
  ) {
    const due = detectDueAt(normalized, now) ?? new Date(now.getTime() + DEFAULT_RESEARCH_WINDOW_HOURS * 3_600_000);
    return { category: "research", dueAt: due.toISOString() };
  }
  return { category: "instant" };
}
