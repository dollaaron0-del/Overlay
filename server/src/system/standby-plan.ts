import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

/**
 * Weckplan: when the server wakes itself after the nightly standby.
 *
 * One small file that the Mond-Knopf panel edits and that the root-side
 * standby scripts read (scripts/standby/weckplan.py in Emmy's workspace). Until
 * 2026-11-16 the automatic nightly standby hard-coded 07:00 and the time in
 * the panel only applied when Aaron pressed the button himself.
 *
 *   standard   wake time on every morning without an exception
 *   ausnahmen  a range of mornings (von..bis, inclusive) with its own wake
 *              time, or `wecken: null` = do not wake on those mornings at all
 *              (the server sleeps through to the first morning after). When
 *              two overlap, the one added last wins.
 *
 * `nextWake` below is the same calculation as `naechste()` in weckplan.py —
 * this side only previews, the script is what actually sets the RTC alarm.
 * Change both together; the test cases are identical on purpose.
 *
 * Written in place (no rename) so the file keeps its owner and stays writable
 * for both this server and Emmy's CLI.
 */

export type StandbyException = {
  id: string;
  von: string;
  bis: string;
  wecken: string | null;
  notiz: string;
};

export type StandbyPlan = {
  standard: string;
  ausnahmen: StandbyException[];
};

export type NextWake = {
  /** Local wall-clock date and time of the next wake-up. */
  datum: string;
  zeit: string;
  grund: string;
  /** Mornings skipped because of a "nicht wecken" exception. */
  uebersprungen: number;
  /** id of the ausnahme that set zeit/grund, or null when it's the standard time (or more than one exception is involved). */
  ausnahmeId: string | null;
};

const STORE_PATH = path.join(process.cwd(), "data", "standby-plan.json");
const FALLBACK = "07:00";
const MAX_DAYS = 28; // this board's RTC: "alarms up to one month"
const MAX_EXCEPTIONS = 50;
const LEAD_MS = 300_000; // like server-standby.sh: a wake time <5 min away no longer counts
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

function isRealDate(s: unknown): s is string {
  if (typeof s !== "string") return false;
  const m = DATE_RE.exec(s);
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}

function isoDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function newId(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, "0");
}

/** Turns arbitrary JSON into a valid plan. Anything invalid is dropped. */
export function sanitizePlan(raw: unknown): StandbyPlan {
  const plan: StandbyPlan = { standard: FALLBACK, ausnahmen: [] };
  if (typeof raw !== "object" || raw === null) return plan;
  const r = raw as { standard?: unknown; ausnahmen?: unknown };
  if (typeof r.standard === "string" && TIME_RE.test(r.standard)) plan.standard = r.standard;
  if (!Array.isArray(r.ausnahmen)) return plan;
  for (const item of r.ausnahmen.slice(0, MAX_EXCEPTIONS)) {
    if (typeof item !== "object" || item === null) continue;
    const a = item as Record<string, unknown>;
    if (!isRealDate(a.von) || !isRealDate(a.bis) || a.bis < a.von) continue;
    const wecken = a.wecken === null || a.wecken === undefined ? null : a.wecken;
    if (wecken !== null && !(typeof wecken === "string" && TIME_RE.test(wecken))) continue;
    const notiz = typeof a.notiz === "string" ? a.notiz.split(/\s+/).filter(Boolean).join(" ").slice(0, 80) : "";
    const id = typeof a.id === "string" && ID_RE.test(a.id) ? a.id : newId();
    plan.ausnahmen.push({ id, von: a.von, bis: a.bis, wecken: wecken as string | null, notiz });
  }
  return plan;
}

/** Strict check for input coming from the UI: reject instead of silently dropping. */
export function validatePlanInput(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) return "Plan fehlt";
  const r = raw as { standard?: unknown; ausnahmen?: unknown };
  if (typeof r.standard !== "string" || !TIME_RE.test(r.standard)) return "Standard-Weckzeit muss HH:MM sein";
  if (!Array.isArray(r.ausnahmen)) return "ausnahmen muss eine Liste sein";
  if (r.ausnahmen.length > MAX_EXCEPTIONS) return `höchstens ${MAX_EXCEPTIONS} Ausnahmen`;
  for (const item of r.ausnahmen) {
    if (typeof item !== "object" || item === null) return "ungültige Ausnahme";
    const a = item as Record<string, unknown>;
    if (!isRealDate(a.von) || !isRealDate(a.bis)) return "Von/Bis müssen gültige Daten sein";
    if (a.bis < a.von) return "Bis liegt vor Von";
    if (a.wecken !== null && a.wecken !== undefined && !(typeof a.wecken === "string" && TIME_RE.test(a.wecken))) {
      return "Weckzeit einer Ausnahme muss HH:MM sein (oder leer für „nicht wecken“)";
    }
  }
  return null;
}

function ruleFor(plan: StandbyPlan, day: string): { zeit: string | null; grund: string; ausnahmeId: string | null } {
  for (let i = plan.ausnahmen.length - 1; i >= 0; i--) {
    const a = plan.ausnahmen[i];
    if (a.von <= day && day <= a.bis) {
      return { zeit: a.wecken, grund: a.notiz ? `Ausnahme: ${a.notiz}` : "Ausnahme", ausnahmeId: a.id };
    }
  }
  return { zeit: plan.standard, grund: "Standard", ausnahmeId: null };
}

export function nextWake(plan: StandbyPlan, now: Date = new Date()): NextWake {
  let skipped = 0;
  for (let i = 0; i <= MAX_DAYS; i++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
    const { zeit, grund, ausnahmeId } = ruleFor(plan, isoDate(day));
    if (zeit === null) {
      skipped++;
      continue;
    }
    const [h, m] = zeit.split(":").map(Number);
    const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h, m);
    if (at.getTime() - now.getTime() > LEAD_MS) {
      return { datum: isoDate(day), zeit, grund, uebersprungen: skipped, ausnahmeId };
    }
  }
  // More than MAX_DAYS of "nicht wecken" in a row: the RTC alarm does not
  // reach further, so wake on the last possible morning at the standard time.
  // Possibly several overlapping exceptions caused the skips, so no single id applies.
  const last = new Date(now.getFullYear(), now.getMonth(), now.getDate() + MAX_DAYS);
  return {
    datum: isoDate(last),
    zeit: plan.standard,
    grund: `Obergrenze ${MAX_DAYS} Tage`,
    uebersprungen: skipped,
    ausnahmeId: null,
  };
}

export async function getStandbyPlan(): Promise<StandbyPlan> {
  try {
    return sanitizePlan(JSON.parse(await readFile(STORE_PATH, "utf8")));
  } catch {
    return sanitizePlan(null);
  }
}

export async function setStandbyPlan(raw: unknown, now: Date = new Date()): Promise<StandbyPlan> {
  const plan = sanitizePlan(raw);
  const today = isoDate(now);
  plan.ausnahmen = plan.ausnahmen.filter((a) => a.bis >= today);
  await mkdir(path.dirname(STORE_PATH), { recursive: true });
  await writeFile(STORE_PATH, JSON.stringify(plan, null, 2) + "\n", "utf8");
  return plan;
}
