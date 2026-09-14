import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyTask,
  detectDueAt,
  detectIntervalHours,
  isResearchDeclined,
  DEFAULT_INTERVAL_HOURS,
} from "./emmy-categorize.js";

// A fixed Monday so weekday and week-window maths stay deterministic.
const MONDAY = new Date(2026, 7, 10, 9, 0, 0); // 2026-08-10, a Monday

test("plain short jobs land in 'instant'", () => {
  for (const text of [
    "Rechnung an Meier schreiben",
    "Kurz die Logs vom Backup anschauen",
    "Wie heißt das Kabel für den Monitor?",
  ]) {
    assert.equal(classifyTask(text, MONDAY).category, "instant", text);
  }
});

test("an instant task carries neither a window nor an interval", () => {
  const result = classifyTask("Rechnung an Meier schreiben", MONDAY);
  assert.equal(result.dueAt, undefined);
  assert.equal(result.intervalHours, undefined);
});

test("research wording lands in 'research' with a time window", () => {
  for (const text of [
    "Recherchiere Anbieter für Solarspeicher",
    "Vergleiche die Preise der drei Kandidaten",
    "Analysiere, warum der Server nachts einbricht",
    "Mach mir einen Überblick über die Optionen",
  ]) {
    const result = classifyTask(text, MONDAY);
    assert.equal(result.category, "research", text);
    assert.ok(result.dueAt, `${text} should get a window`);
  }
});

test("research without a stated deadline gets a one-week window", () => {
  const result = classifyTask("Recherchiere Anbieter für Solarspeicher", MONDAY);
  assert.equal(new Date(result.dueAt!).toISOString(), new Date(MONDAY.getTime() + 7 * 24 * 3_600_000).toISOString());
});

test("research picks up the deadline stated in the text", () => {
  const friday = classifyTask("Recherchiere bis Freitag die Anbieter", MONDAY);
  const due = new Date(friday.dueAt!);
  assert.equal(due.getDay(), 5, "Friday");
  assert.equal(due.getDate(), 14, "the Friday of the same week");
  assert.equal(due.getHours(), 23, "day-granular windows end at end of day");

  const inThree = new Date(classifyTask("Analysiere das in 3 Tagen", MONDAY).dueAt!);
  assert.equal(inThree.getDate(), 13);
});

test("recurring wording lands in 'recurring' with the stated cadence", () => {
  const cases: [string, number][] = [
    ["Prüfe täglich die Backups", 24],
    ["Schau stündlich nach dem Speicherplatz", 1],
    ["Wöchentlich die offenen Updates durchgehen", 24 * 7],
    ["Alle 6 Stunden die Temperatur checken", 6],
    ["Alle 2 Tage den Log-Ordner aufräumen", 48],
    ["Jeden Montag den Wochenbericht bauen", 24 * 7],
  ];
  for (const [text, hours] of cases) {
    const result = classifyTask(text, MONDAY);
    assert.equal(result.category, "recurring", text);
    assert.equal(result.intervalHours, hours, text);
  }
});

test("monitoring without a cadence still recurs, once a day", () => {
  for (const text of ["Behalte die Festplattenauslastung im Auge", "Überwache den Backup-Job", "Beobachte die CPU-Last"]) {
    const result = classifyTask(text, MONDAY);
    assert.equal(result.category, "recurring", text);
    assert.equal(result.intervalHours, DEFAULT_INTERVAL_HOURS, text);
  }
});

test("a recurring task carries no due date — the interval is its schedule", () => {
  assert.equal(classifyTask("Prüfe täglich die Backups", MONDAY).dueAt, undefined);
});

test("recurrence beats research when a task says both", () => {
  const result = classifyTask("Recherchiere jede Woche die neuen Angebote", MONDAY);
  assert.equal(result.category, "recurring", "a repeating research job must not lose its repetition");
  assert.equal(result.intervalHours, 24 * 7);
});

test("'jeden Morgen' is a cadence, not the deadline 'morgen'", () => {
  const result = classifyTask("Jeden Morgen die Mails durchgehen", MONDAY);
  assert.equal(result.category, "recurring");
  assert.equal(result.intervalHours, 24);
});

test("classification is case-insensitive", () => {
  assert.equal(classifyTask("RECHERCHIERE DAS MAL", MONDAY).category, "research");
  assert.equal(classifyTask("TÄGLICH PRÜFEN", MONDAY).category, "recurring");
});

test("detectIntervalHours reports nothing when no cadence is stated", () => {
  assert.equal(detectIntervalHours("rechnung schreiben"), undefined);
  assert.equal(detectIntervalHours("alle 30 minuten pingen"), 0.5);
});

test("detectDueAt understands the common German date forms", () => {
  const at = (text: string) => detectDueAt(text, MONDAY)!;
  assert.equal(at("bis morgen").getDate(), 11);
  assert.equal(at("bis übermorgen").getDate(), 12);
  assert.equal(at("in 2 wochen").getDate(), 24);
  assert.equal(at("bis 20.08.").getDate(), 20);
  assert.equal(at("bis 2026-09-01").getMonth(), 8);
  assert.equal(at("diese woche").getDay(), 0, "ends on the coming Sunday");
  assert.equal(at("nächste woche").getDate(), 23, "the Sunday after that");
  assert.equal(at("bis ende des monats").getDate(), 31);
  assert.equal(detectDueAt("irgendwann mal", MONDAY), undefined);
});

test("a bare day-month date that already passed this year means next year", () => {
  const due = detectDueAt("bis 05.02.", MONDAY)!;
  assert.equal(due.getFullYear(), MONDAY.getFullYear() + 1);
  assert.equal(due.getMonth(), 1);
});

test("hour-granular windows keep their exact time instead of snapping to end of day", () => {
  const due = detectDueAt("in 3 stunden", MONDAY)!;
  assert.equal(due.getHours(), 12);
  assert.equal(due.getMinutes(), 0);
});

test("'bis heute 19 Uhr' honours the stated clock time instead of 23:59", () => {
  const due = detectDueAt("bis heute abend um 19.00uhr", MONDAY)!;
  assert.equal(due.getDate(), 10);
  assert.equal(due.getHours(), 19);
  assert.equal(due.getMinutes(), 0);

  // A time already past today falls back to end of day.
  const past = detectDueAt("heute 7 uhr", MONDAY)!;
  assert.equal(past.getHours(), 23);
  assert.equal(past.getMinutes(), 59);
});

test("'über Nacht' means done by tomorrow morning, not just sometime tomorrow", () => {
  const due = detectDueAt("schau dir das über nacht an", MONDAY)!;
  assert.equal(due.getDate(), 11);
  assert.equal(due.getHours(), 8);
  assert.equal(due.getMinutes(), 0);

  assert.equal(detectDueAt("look at this overnight", MONDAY)!.getHours(), 8);
});

test("a bare question mentioning research is a discussion, not a directive", () => {
  // 2026-09-13: Aaron got bitten twice by exactly this — a question that
  // merely mentions "Recherche" spun off a whole task chat with a
  // clarifying gate he had no real answer for.
  for (const text of [
    "Können wir bevor wir weitermachen die tiefen Recherche kalibrieren?",
    "Ok hast du das Thema steuern durchdrungen? oder sollten wir eine allgemeinere tiefe Recherche zum Thema Steuern machen?",
    "Würde es Sinn ergeben, dazu mal eine tiefe Recherche zu machen?",
  ]) {
    assert.equal(classifyTask(text, MONDAY).category, "instant", text);
  }
});

test("an explicit go-ahead still starts research even phrased as a question", () => {
  const result = classifyTask("Ja fang mal an und würde es Sinn ergeben, eine tiefe Recherche zu machen?", MONDAY);
  assert.equal(result.category, "research");
  assert.ok(result.dueAt);
});

test("a complaint about an unwanted research run doesn't start another one", () => {
  // 2026-09-13 Abend: die Beschwerde selbst enthielt "recherche" und kein
  // Fragezeichen, hat der Fragen-Guard nicht gegriffen und einen dritten
  // ungewollten Task-Chat ausgelöst.
  for (const text of [
    "Warum machst du schon wieder eine recherche ich habe nie gesagt das du eine starten sollst",
    "warum startest du ständig neue Was ist los mit dir",
  ]) {
    assert.equal(classifyTask(text, MONDAY).category, "instant", text);
  }
});

test("a rule statement about when research should trigger doesn't start one itself", () => {
  // 2026-09-13 22:xx: viertes Mal am selben Tag — diesmal keine Beschwerde
  // über die Vergangenheit, sondern eine Regel für die Zukunft, die selbst
  // ein zitiertes "starte eine recherche" enthielt (hätte RESEARCH_GO_AHEAD
  // sonst mit ausgelöst).
  const text =
    "Eine recherche wird erst getrigert wenn ich expliziet sage starte eine recherche dazu und alle fragen beantwortet sind die du brauchst für die Rahmenbedingeungen wie z.B. Länge genaues Thema";
  assert.equal(classifyTask(text, MONDAY).category, "instant", text);
});

test("a passive question about whether research is being triggered doesn't start one", () => {
  // 2026-09-13 22:16: fünftes Mal am selben Tag. Passiv-Konstruktion ("wird
  // ... getriggert") ohne Fragezeichen — Aaron beobachtet/hinterfragt das
  // Systemverhalten, gibt keinen Auftrag.
  for (const text of ["Wird jetzt eine recherche getriggert", "Es passiert immer noch"]) {
    assert.equal(classifyTask(text, MONDAY).category, "instant", text);
  }
});

test("a bare mention of the word 'recherche' with no go-ahead verb doesn't start one", () => {
  // 2026-09-13 22:21: sechstes Mal am selben Tag — ein einzelnes Wort ohne
  // jedes Imperativ-Verb traf keinen der bisherigen Guards (keine Frage,
  // kein Meta-Kommentar), lit RESEARCH_HINTS aber trotzdem. Aarons eigene
  // Regel ("nur wenn ich explizit sage starte eine Recherche") jetzt als
  // positiver RESEARCH_GO_AHEAD-Zwang in classifyTask verankert statt als
  // weitere Ausschluss-Regex.
  for (const text of ["recherche", "Recherche", "irgendwas mit recherche halt"]) {
    assert.equal(classifyTask(text, MONDAY).category, "instant", text);
  }
});

// --- 2026-09-14: incident #6 and the worth-it question -----------------------
// Aaron reported that merely *describing* the trigger, or asking whether a
// research would be worthwhile, still started one. Both phrasings had slipped
// past the go-ahead whitelist: "zu starten" matched the old infinitive-tolerant
// /start(e|et|en)?/, and a sentence-initial "Macht …?" matched the imperative
// pattern, which also disarmed the question guard.

test("describing the trigger is never an order (incident #6)", () => {
  for (const text of [
    "Wenn ich in der Overlay konversation das wort tiefen Recherche schreibe dann fägst du direkt an eine zu starten",
    "sobald eine Recherche gestartet wird verschwindet der Chat",
    "das Problem ist dass beim Wort Recherche sofort eine Analyse startet",
  ]) {
    assert.notEqual(classifyTask(text, MONDAY).category, "research", text);
  }
});

test("asking whether a research is worthwhile is advice, not an assignment", () => {
  for (const text of [
    "Macht eine tiefe Recherche zu Steuern Sinn?",
    "ergibt es Sinn eine Recherche zum Thema Steuern anzustupsen?",
    "Lohnt sich eine Analyse der ETF-Besteuerung?",
    "Was meinst du, sollten wir das mal untersuchen?",
  ]) {
    assert.notEqual(classifyTask(text, MONDAY).category, "research", text);
  }
});

test("an explicit imperative still starts research", () => {
  for (const text of [
    "mach mir bitte eine tiefe Recherche zum Thema Steuern",
    "starte eine Recherche zu ETF-Besteuerung, bis morgen",
    "leg los mit der Analyse der Depotstruktur",
  ]) {
    assert.equal(classifyTask(text, MONDAY).category, "research", text);
  }
});

// --- in-place clarification: declining it ------------------------------------
// The goal/time-budget question is now asked in the chat Aaron is looking at,
// and his next message answers it. A refusal must not be mistaken for the
// answer, which would create the very task he just turned down.

test("a refusal of the clarifying question is recognised as such", () => {
  for (const text of [
    "ne lass mal",
    "Nein, brauch ich doch nicht",
    "vergiss es",
    "keine Recherche bitte",
    "erstmal nicht",
    "lass stecken",
  ]) {
    assert.equal(isResearchDeclined(text), true, text);
  }
});

test("a real answer to the clarifying question is not a refusal", () => {
  for (const text of [
    "Ziel ist ein Überblick über die Abgeltungssteuer bei ETFs, bis Freitag",
    "Mir geht es um die Kosten, nimm dir zwei Tage",
    "Vor allem die steuerliche Behandlung von Thesaurierern",
  ]) {
    assert.equal(isResearchDeclined(text), false, text);
  }
});
