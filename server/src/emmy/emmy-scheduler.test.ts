import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { EmmyChat } from "@overlay/shared";

// config.ts (OPENCLAW_HOOK_URL etc.) is a frozen singleton evaluated at
// first import, and emmy-store.ts caches its JSON store in memory once per
// process — same reasoning as emmy-store.test.ts and openclaw-webhook.test.ts
// for why everything below is a dynamic import after chdir + env setup, and
// why the fixture chats are written straight to disk BEFORE that first
// import: it lets each fixture carry an exact, hand-picked createdAt/
// lastRecurringCheckAt without waiting on real time to pass.
let tmpCwd: string;
let originalCwd: string;
let store: typeof import("./emmy-store.js");
let scheduler: typeof import("./emmy-scheduler.js");
let auditLog: typeof import("../audit/audit-log.js");
let limitState: typeof import("./claude-limit-state.js");
let mockServer: http.Server;
let receivedSessionKeys: string[];
let receivedMessagesByChatId: Record<string, string>;

// A designated sessionKey the mock OpenClaw gateway rejects with 500, to
// exercise the "gateway down" path without needing a second process/env.
const FAILING_CHAT_ID = "gateway-down-recurring";
const RESEARCH_FAILING_CHAT_ID = "gateway-down-research-due";

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

before(async () => {
  receivedSessionKeys = [];
  receivedMessagesByChatId = {};
  mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const parsed = JSON.parse(body) as { sessionKey: string; message: string };
      receivedSessionKeys.push(parsed.sessionKey);
      // sessionKey is "agent:main:overlay:<chatId>" (see sessionKeyFor in emmy-turn-message.ts).
      const chatId = parsed.sessionKey.replace("agent:main:overlay:", "");
      receivedMessagesByChatId[chatId] = parsed.message;
      if (
        parsed.sessionKey === `agent:main:overlay:${FAILING_CHAT_ID}` ||
        parsed.sessionKey === `agent:main:overlay:${RESEARCH_FAILING_CHAT_ID}`
      ) {
        res.writeHead(500);
        res.end("gateway unreachable");
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const address = mockServer.address();
  if (!address || typeof address === "string") throw new Error("expected a bound TCP address");
  const hookUrl = `http://127.0.0.1:${address.port}/hooks/agent`;

  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-emmy-scheduler-test-"));
  process.chdir(tmpCwd);

  process.env.APPS_ROOT = path.join(tmpCwd, "apps-root");
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  process.env.OPENCLAW_HOOK_URL = hookUrl;
  process.env.OPENCLAW_HOOK_TOKEN = "test-hook-token";
  process.env.EMMY_INBOUND_TOKEN = "test-inbound-token";

  const now = Date.now();
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString();

  function chat(overrides: Partial<EmmyChat> & Pick<EmmyChat, "id">): EmmyChat {
    return {
      kind: "task",
      title: overrides.id,
      status: "open",
      createdAt: iso(-30 * HOUR_MS),
      updatedAt: iso(-30 * HOUR_MS),
      category: "recurring",
      categorySource: "auto",
      intervalHours: 6,
      ...overrides,
    };
  }

  const chats: EmmyChat[] = [
    // Interval elapsed since the last check -> due.
    chat({ id: "due-recurring", lastRecurringCheckAt: iso(-7 * HOUR_MS) }),
    // Interval not yet elapsed -> not due.
    chat({ id: "not-due-recurring", lastRecurringCheckAt: iso(-2 * HOUR_MS) }),
    // Never checked before; falls back to createdAt, which is old enough -> due.
    chat({ id: "first-run-recurring", createdAt: iso(-7 * HOUR_MS), updatedAt: iso(-7 * HOUR_MS) }),
    // Otherwise due, but marked done -> ignored.
    chat({ id: "done-recurring", status: "done", lastRecurringCheckAt: iso(-7 * HOUR_MS) }),
    // Wrong category, even though a dueAt/interval-shaped field is old -> ignored.
    chat({ id: "research-task", category: "research", intervalHours: undefined, dueAt: iso(-1 * HOUR_MS) }),
    chat({ id: "instant-task", category: "instant", intervalHours: undefined }),
    // Due, but the mock gateway rejects this one's sessionKey with 500.
    chat({ id: FAILING_CHAT_ID, lastRecurringCheckAt: iso(-7 * HOUR_MS) }),

    // --- research-due-check fixtures ---
    // dueAt already passed, still pre-discussion -> due for a status-check nudge.
    chat({ id: "research-due", category: "research", intervalHours: undefined, dueAt: iso(-1 * HOUR_MS) }),
    // dueAt still in the future -> not due yet.
    chat({ id: "research-not-due", category: "research", intervalHours: undefined, dueAt: iso(1 * HOUR_MS) }),
    // dueAt passed, but she already delivered her first summary -> no nudge needed.
    chat({
      id: "research-in-discussion",
      category: "research",
      intervalHours: undefined,
      dueAt: iso(-1 * HOUR_MS),
      researchPhase: "discussion",
    }),
    // dueAt passed, but already nudged once before -> not re-triggered every tick.
    chat({
      id: "research-already-nudged",
      category: "research",
      intervalHours: undefined,
      dueAt: iso(-1 * HOUR_MS),
      dueCheckSentAt: iso(-10 * 60_000),
    }),
    // Due, but the mock gateway rejects this one's sessionKey with 500.
    chat({ id: RESEARCH_FAILING_CHAT_ID, category: "research", intervalHours: undefined, dueAt: iso(-1 * HOUR_MS) }),

    // --- stalled-research watchdog fixtures ---
    // in_progress, no messages at all, createdAt past the stall window -> stuck since createdAt.
    chat({
      id: "stall-no-messages",
      category: "research",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-5 * HOUR_MS),
      updatedAt: iso(-5 * HOUR_MS),
    }),
    // in_progress, well within the stall window -> left alone.
    // 2026-09-14: this used to sit at exactly -1h. That was "well within" when
    // RESEARCH_STALL_HOURS was 4, but the threshold was lowered to 1 on
    // 2026-09-12 (see memory/overlay-model-routing.md) and the fixture was not
    // moved with it, so it landed exactly ON the boundary — and the check is
    // `>=`, so this permanently-red test was a stale fixture, not a code bug.
    chat({
      id: "stall-not-yet",
      category: "research",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-20 * MINUTE_MS),
      updatedAt: iso(-20 * MINUTE_MS),
    }),
    // Aaron sent a "did this start?" nudge 30min ago, but Emmy never answered
    // -> still stuck since createdAt; the recent "me" message must not mask it.
    chat({
      id: "stall-masked-by-aaron-nudge",
      category: "research",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-8 * HOUR_MS),
      updatedAt: iso(-0.5 * HOUR_MS),
    }),
    // A genuine recent progress ping FROM EMMY -> real sign of life, not stuck.
    chat({
      id: "stall-recent-emmy-ping",
      category: "research",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-8 * HOUR_MS),
      updatedAt: iso(-0.5 * HOUR_MS),
    }),
    // Already retried up to the limit -> gives up instead of redispatching again.
    chat({
      id: "stall-gives-up",
      category: "research",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-20 * HOUR_MS),
      researchStallRetries: 2,
      researchStallNudgedAt: iso(-5 * HOUR_MS),
    }),

    // --- claude-limit resume fixture ---
    // Instant task chat parked while both Abos were limited -> resent on the Claude chain.
    chat({
      id: "paused-instant-task",
      category: "instant",
      intervalHours: undefined,
      status: "in_progress",
      claudeLimitPausedAt: iso(-20 * MINUTE_MS),
      claudeLimitPendingFrom: iso(-20 * MINUTE_MS),
    }),

    // --- interrupted-dispatch resume fixtures ---
    // Instant task chat whose dispatch was still marked in-flight -> Overlay
    // died mid-send (pm2 restart), so this process never ran isWorking for it.
    chat({
      id: "interrupted-task",
      category: "instant",
      intervalHours: undefined,
      status: "in_progress",
      createdAt: iso(-5 * MINUTE_MS),
      updatedAt: iso(-5 * MINUTE_MS),
      dispatchInFlightSince: iso(-5 * MINUTE_MS),
    }),
    // Research task, same interruption, pre-discussion phase -> the
    // "continue the research" branch, not the plain resend. createdAt is
    // deliberately recent (not the chat() factory's 30h-old default): a
    // research chat older than RESEARCH_STALL_HOURS is exactly what
    // runStalledResearchWatchdogTick's own test section looks for, and that
    // section runs earlier in this file — it would mark this chat working
    // via its own redispatch, in-memory state that (unlike the fixtures
    // reloaded per describe) carries across the rest of this file's tests,
    // and this chat would then wrongly look "genuinely still running" to
    // the assertions below for a reason that has nothing to do with them.
    chat({
      id: "interrupted-research",
      category: "research",
      intervalHours: undefined,
      researchPhase: "gathering",
      status: "in_progress",
      createdAt: iso(-5 * MINUTE_MS),
      updatedAt: iso(-5 * MINUTE_MS),
      dispatchInFlightSince: iso(-5 * MINUTE_MS),
    }),
    // Marked in-flight, but a turn for it is genuinely still running in
    // *this* process (markWorking called in the test below before the tick)
    // -> must NOT be treated as interrupted.
    chat({
      id: "interrupted-still-working",
      category: "instant",
      intervalHours: undefined,
      status: "in_progress",
      dispatchInFlightSince: iso(-5 * MINUTE_MS),
    }),

    // --- resumeChatNow (the "Jetzt nochmal versuchen" button) fixtures ---
    // NOT pre-paused here, unlike paused-instant-task above: every chat with
    // claudeLimitPausedAt set gets swept up by *any* runClaudeLimitResumeTick
    // call, including the unrelated one in an earlier test in this same
    // file — pre-pausing this fixture would have it resumed (and the pause
    // cleared) before the manual-resume tests below ever got to it. Each
    // test pauses it itself, right before using it.
    chat({ id: "manual-resume-task", category: "instant", intervalHours: undefined, status: "in_progress" }),
    chat({ id: "manual-resume-none-paused", category: "instant", intervalHours: undefined }),
  ];

  const messages = [
    { id: "m1", chatId: "stall-masked-by-aaron-nudge", role: "me" as const, text: "Läuft das schon?", at: iso(-0.5 * HOUR_MS) },
    { id: "m2", chatId: "stall-recent-emmy-ping", role: "emmy" as const, text: "Noch dabei, brauche 2h mehr.", at: iso(-0.5 * HOUR_MS) },
    { id: "m3", chatId: "paused-instant-task", role: "me" as const, text: "Prüf bitte die Fristen.", at: iso(-20 * MINUTE_MS) },
    { id: "m4", chatId: "interrupted-task", role: "me" as const, text: "Wie ist der Stand beim Rechnungsprogramm?", at: iso(-5 * MINUTE_MS) },
    { id: "m5", chatId: "interrupted-still-working", role: "me" as const, text: "Noch da?", at: iso(-5 * MINUTE_MS) },
    { id: "m6", chatId: "manual-resume-task", role: "me" as const, text: "Was ist mit Punkt 3?", at: iso(-3 * MINUTE_MS) },
  ];

  await fs.mkdir(path.join(tmpCwd, "data"), { recursive: true });
  await fs.writeFile(
    path.join(tmpCwd, "data", "emmy-chats.json"),
    JSON.stringify({ chats, messages, archive: [] }, null, 2),
    "utf8",
  );

  store = await import("./emmy-store.js");
  scheduler = await import("./emmy-scheduler.js");
  auditLog = await import("../audit/audit-log.js");
  limitState = await import("./claude-limit-state.js");
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

// One real tick covers every scenario at once (all fixtures already seeded
// above) — cheaper than a fresh store per scenario, and avoids the risk of
// one test's chat becoming newly due by the time a later test's tick runs.
let result: { triggered: string[]; failed: string[] };
test("run the one tick every scenario below asserts against", async () => {
  result = await scheduler.runRecurringTasksTick();
});

test("triggers a recurring chat whose interval has elapsed since the last check", async () => {
  assert.ok(result.triggered.includes("due-recurring"));
  const updated = await store.getChat("due-recurring");
  assert.ok(updated?.lastRecurringCheckAt);
  assert.ok(new Date(updated!.lastRecurringCheckAt!).getTime() > Date.now() - 60_000, "should be bumped to ~now");
});

test("does not trigger a recurring chat still within its interval", async () => {
  assert.ok(!result.triggered.includes("not-due-recurring"));
  assert.ok(!result.failed.includes("not-due-recurring"));
  const untouched = await store.getChat("not-due-recurring");
  assert.ok(untouched?.lastRecurringCheckAt);
  assert.ok(new Date(untouched!.lastRecurringCheckAt!).getTime() < Date.now() - HOUR_MS, "unchanged, still ~2h old");
});

test("on first run (no lastRecurringCheckAt yet) falls back to createdAt", async () => {
  assert.ok(result.triggered.includes("first-run-recurring"));
  const updated = await store.getChat("first-run-recurring");
  assert.ok(updated?.lastRecurringCheckAt, "now has a lastRecurringCheckAt after its first check");
});

test("ignores a done task even if its interval elapsed", async () => {
  assert.ok(!result.triggered.includes("done-recurring"));
  assert.ok(!result.failed.includes("done-recurring"));
});

test("ignores research and instant tasks", async () => {
  assert.ok(!result.triggered.includes("research-task"));
  assert.ok(!result.triggered.includes("instant-task"));
});

test("a failed sendEmmyHookTurn leaves lastRecurringCheckAt untouched so the next tick retries", async () => {
  assert.ok(result.failed.includes(FAILING_CHAT_ID));
  assert.ok(!result.triggered.includes(FAILING_CHAT_ID));
  const untouched = await store.getChat(FAILING_CHAT_ID);
  assert.ok(new Date(untouched!.lastRecurringCheckAt!).getTime() < Date.now() - HOUR_MS, "unchanged, still ~7h old");
});

test("does not block other due chats when one chat's turn fails", async () => {
  // due-recurring and first-run-recurring both still triggered despite
  // gateway-down-recurring failing in the same tick.
  assert.ok(result.triggered.includes("due-recurring"));
  assert.ok(result.triggered.includes("first-run-recurring"));
});

test("summarizes the tick in one audit log entry", async () => {
  const entries = await auditLog.listAuditEntries();
  const entry = entries.find((e) => e.type === "recurring_task_triggered");
  assert.ok(entry, "expected a recurring_task_triggered audit entry");
  assert.equal(entry?.actor, "emmy-scheduler");
  assert.match(entry?.detail ?? "", /triggered=2 failed=1/);
});

test("sent exactly one turn per due chat, addressed to its own isolated session", async () => {
  assert.ok(receivedSessionKeys.includes("agent:main:overlay:due-recurring"));
  assert.ok(receivedSessionKeys.includes("agent:main:overlay:first-run-recurring"));
  assert.ok(receivedSessionKeys.includes(`agent:main:overlay:${FAILING_CHAT_ID}`));
  assert.ok(!receivedSessionKeys.includes("agent:main:overlay:not-due-recurring"));
});

// ---- research due-check tick -------------------------------------------------

let researchResult: { triggered: string[]; failed: string[] };
test("run the research due-check tick every scenario below asserts against", async () => {
  researchResult = await scheduler.runResearchDueChecksTick();
});

test("triggers a research task whose dueAt has passed and is still pre-discussion", async () => {
  assert.ok(researchResult.triggered.includes("research-due"));
  const updated = await store.getChat("research-due");
  assert.ok(updated?.dueCheckSentAt);
  assert.ok(new Date(updated!.dueCheckSentAt!).getTime() > Date.now() - 60_000, "should be stamped to ~now");
});

test("the turn sent to a due research task asks for a status, not another open-ended 'take your time'", async () => {
  const prompt = receivedMessagesByChatId["research-due"];
  assert.ok(prompt, "expected a turn to have been sent for research-due");
  assert.match(prompt, /Status-Check/);
  assert.match(prompt, /noch mehr Zeit/);
  assert.match(prompt, /vollständige, ausführliche Zusammenfassung/);
  assert.doesNotMatch(prompt, /über Nacht sind ausdrücklich erwünscht/);
});

test("does not trigger a research task whose dueAt is still in the future", async () => {
  assert.ok(!researchResult.triggered.includes("research-not-due"));
  const untouched = await store.getChat("research-not-due");
  assert.ok(!untouched?.dueCheckSentAt);
});

test("does not trigger a research task that already delivered its first summary", async () => {
  assert.ok(!researchResult.triggered.includes("research-in-discussion"));
  const untouched = await store.getChat("research-in-discussion");
  assert.ok(!untouched?.dueCheckSentAt);
});

test("does not re-trigger a research task already nudged once", async () => {
  assert.ok(!researchResult.triggered.includes("research-already-nudged"));
  const untouched = await store.getChat("research-already-nudged");
  assert.ok(new Date(untouched!.dueCheckSentAt!).getTime() < Date.now() - 60_000, "unchanged, still the original nudge timestamp");
});

test("a failed sendEmmyHookTurn leaves dueCheckSentAt unset so the next tick retries", async () => {
  assert.ok(researchResult.failed.includes(RESEARCH_FAILING_CHAT_ID));
  assert.ok(!researchResult.triggered.includes(RESEARCH_FAILING_CHAT_ID));
  const untouched = await store.getChat(RESEARCH_FAILING_CHAT_ID);
  assert.ok(!untouched?.dueCheckSentAt);
});

test("summarizes the research due-check tick in one audit log entry", async () => {
  const entries = await auditLog.listAuditEntries();
  const entry = entries.find((e) => e.type === "research_due_check_triggered");
  assert.ok(entry, "expected a research_due_check_triggered audit entry");
  assert.equal(entry?.actor, "emmy-scheduler");
  // triggered=2: "research-due" plus the pre-existing "research-task" fixture
  // (used above only to assert the *recurring* tick ignores it) — it's also a
  // past-dueAt, pre-discussion research chat, so this tick picks it up too.
  assert.match(entry?.detail ?? "", /triggered=2 failed=1/);
});

// ---- stalled-research watchdog -----------------------------------------------

let watchdogResult: { redispatched: string[]; gaveUp: string[] };
test("run the stalled-research watchdog tick every scenario below asserts against", async () => {
  watchdogResult = await scheduler.runStalledResearchWatchdogTick();
});

test("redispatches a research task stuck since createdAt with no messages at all", async () => {
  assert.ok(watchdogResult.redispatched.includes("stall-no-messages"));
});

test("does not touch a research task still well within the stall window", async () => {
  assert.ok(!watchdogResult.redispatched.includes("stall-not-yet"));
});

test("Aaron's own 'did this start?' nudge does not reset the stall clock", async () => {
  assert.ok(
    watchdogResult.redispatched.includes("stall-masked-by-aaron-nudge"),
    "a message from Aaron must not mask a turn that never produced an Emmy answer",
  );
});

test("a genuine recent progress ping from Emmy does reset the stall clock", async () => {
  assert.ok(!watchdogResult.redispatched.includes("stall-recent-emmy-ping"));
});

test("gives up after RESEARCH_STALL_MAX_RETRIES instead of redispatching again, and posts a visible message", async () => {
  assert.ok(watchdogResult.gaveUp.includes("stall-gives-up"));
  assert.ok(!watchdogResult.redispatched.includes("stall-gives-up"));
  const messages = await store.listMessages("stall-gives-up");
  const note = messages.find((m) => m.role === "emmy");
  assert.ok(note, "expected a give-up message posted to the chat");
  assert.match(note!.text, /komme.*nicht durch/i);
});

test("summarizes the watchdog tick in one audit log entry", async () => {
  const entries = await auditLog.listAuditEntries();
  const entry = entries.find((e) => e.type === "research_watchdog_ran");
  assert.ok(entry, "expected a research_watchdog_ran audit entry");
  assert.equal(entry?.actor, "emmy-scheduler");
});

test("resends a paused instant task chat once the Claude limit has cleared", async () => {
  const result = await scheduler.runClaudeLimitResumeTick();
  assert.ok(result.resumed.includes("paused-instant-task"));
  assert.match(receivedMessagesByChatId["paused-instant-task"] ?? "", /Automatisch nachgereicht[\s\S]*Prüf bitte die Fristen/);
  const chat = (await store.listChats()).find((c) => c.id === "paused-instant-task");
  assert.equal(chat?.claudeLimitPausedAt ?? null, null);
  assert.equal(chat?.claudeLimitPendingFrom ?? null, null);
});

// One tick, one shared result: runInterruptedDispatchResumeTick() sweeps
// every stuck chat in a single call, so splitting "resumes the task chat" /
// "resumes the research chat" / "leaves the still-working one alone" into
// separate tests each calling the tick again would have the first call
// already resolve every chat the later ones expect to still find stuck
// (interrupted-still-working included, before it had a chance to be marked
// working) — asserted together against the one real tick instead.
test("resumes interrupted task/research chats, leaves a genuinely still-running one alone", async () => {
  const activity = await import("./emmy-activity.js");
  activity.markWorking("interrupted-still-working");
  try {
    const result = await scheduler.runInterruptedDispatchResumeTick();

    assert.ok(result.resumed.includes("interrupted-task"));
    assert.match(
      receivedMessagesByChatId["interrupted-task"] ?? "",
      /Overlay wurde neu gestartet[\s\S]*Wie ist der Stand beim Rechnungsprogramm/,
    );
    const taskChat = (await store.listChats()).find((c) => c.id === "interrupted-task");
    assert.equal(taskChat?.dispatchInFlightSince ?? null, null);

    assert.ok(result.resumed.includes("interrupted-research"));
    assert.match(receivedMessagesByChatId["interrupted-research"] ?? "", /Overlay wurde neu gestartet/);
    const researchChat = (await store.listChats()).find((c) => c.id === "interrupted-research");
    assert.equal(researchChat?.dispatchInFlightSince ?? null, null);

    assert.ok(!result.resumed.includes("interrupted-still-working"));
    const stillWorkingChat = (await store.listChats()).find((c) => c.id === "interrupted-still-working");
    // Still marked in-flight — a genuinely running turn's own dispatch()
    // finally-clause will clear it when it settles, not this tick.
    assert.ok(stillWorkingChat?.dispatchInFlightSince);
  } finally {
    activity.markIdle("interrupted-still-working");
    // Simulates what the chat's own, genuinely-running dispatch() would do
    // on settling normally (see emmy.routes.ts's finally clause) — without
    // this, the marker this test deliberately left set would make the next
    // test's tick call find (and wrongly resume) this chat all over again.
    await store.updateChat("interrupted-still-working", { dispatchInFlightSince: null });
  }
});

test("summarizes the interrupted-dispatch resume tick in one audit log entry", async () => {
  const entries = await auditLog.listAuditEntries();
  const entry = entries.find((e) => e.type === "interrupted_dispatch_resumed");
  assert.ok(entry, "expected an interrupted_dispatch_resumed audit entry");
  assert.equal(entry?.actor, "emmy-scheduler");
});

test("a second tick with nothing left in-flight resumes nothing", async () => {
  const result = await scheduler.runInterruptedDispatchResumeTick();
  assert.equal(result.resumed.length, 0);
});

// --- resumeChatNow ("Jetzt nochmal versuchen") ---

test("resumeChatNow sends a paused task chat immediately and clears the pause, ignoring the global claude-limit flag", async () => {
  // claudeLimitResume's own global getClaudeLimit() gate deliberately does not
  // apply here — a human pressing the button wants a real, current attempt
  // regardless of that cached flag (see resumeOneClaudeLimitedChat's doc
  // comment); simulate the flag still reading "limited" to prove the button
  // doesn't just silently defer to it.
  await limitState.markBothClaudeAbosLimited(null, Date.now() + HOUR_MS);
  // Comfortably before the "m6" fixture message's own timestamp (computed
  // once, back in before(), at suite start) rather than right up against
  // it — this test runs some time after that, so "now minus a few minutes"
  // could otherwise land *after* a message timestamp that looked identical
  // on paper, and the pending-messages filter below is an inclusive ">=".
  const pendingFrom = new Date(Date.now() - 30 * MINUTE_MS).toISOString();
  await store.updateChat("manual-resume-task", {
    claudeLimitPausedAt: pendingFrom,
    claudeLimitPendingFrom: pendingFrom,
  });
  try {
    const result = await scheduler.resumeChatNow("manual-resume-task");
    assert.equal(result.ok, true);
    assert.match(receivedMessagesByChatId["manual-resume-task"] ?? "", /Was ist mit Punkt 3/);
    const chat = (await store.listChats()).find((c) => c.id === "manual-resume-task");
    assert.equal(chat?.claudeLimitPausedAt ?? null, null);
    assert.equal(chat?.claudeLimitPendingFrom ?? null, null);
  } finally {
    await limitState.clearClaudeLimit();
  }
});

test("resumeChatNow on a chat with nothing paused says so instead of silently no-op'ing", async () => {
  const result = await scheduler.resumeChatNow("manual-resume-none-paused");
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /nichts pausiert/);
});

test("resumeChatNow on an unknown chat id reports not found", async () => {
  const result = await scheduler.resumeChatNow("does-not-exist");
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /nicht gefunden/);
});

test("resumeChatNow refuses to double-fire while a turn for the chat is already running", async () => {
  const activity = await import("./emmy-activity.js");
  // Re-pause the same chat id fresh, independent of the success test above.
  await store.updateChat("manual-resume-task", {
    claudeLimitPausedAt: new Date().toISOString(),
    claudeLimitPendingFrom: new Date().toISOString(),
  });
  activity.markWorking("manual-resume-task");
  try {
    const result = await scheduler.resumeChatNow("manual-resume-task");
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /bereits unterwegs/);
    // Still paused -- refusing to double-fire must not clear the marker a
    // genuinely running turn still needs.
    const chat = (await store.listChats()).find((c) => c.id === "manual-resume-task");
    assert.ok(chat?.claudeLimitPausedAt);
  } finally {
    activity.markIdle("manual-resume-task");
    await store.updateChat("manual-resume-task", { claudeLimitPausedAt: null, claudeLimitPendingFrom: null });
  }
});
