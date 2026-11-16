import { Router, type Response } from "express";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";
import {
  listChats,
  getChat,
  createChat,
  updateChat,
  deleteChat,
  listMessages,
  appendMessage,
  listArchive,
  getArchiveEntry,
  listArchivedMessages,
  purgeArchiveEntry,
  GENERAL_CHAT_ID,
} from "./emmy-store.js";
import { publishEmmyMessage, publishEmmyChats, publishEmmyTopicWindows } from "./emmy-bus.js";
import {
  listTopicWindows,
  createTopicWindow,
  patchTopicWindow,
  deleteTopicWindow,
} from "./topic-window-store.js";
import { listActivities, markWorking, markIdle, isWorking } from "./emmy-activity.js";
import { watchHookTurn } from "./emmy-run-watchdog.js";
import {
  classifyTask,
  detectDueAt,
  isResearchDeclined,
  DEFAULT_INTERVAL_HOURS,
  DEFAULT_RESEARCH_WINDOW_HOURS,
} from "./emmy-categorize.js";
import type { EmmyCategory, EmmyChat, EmmyMessage, EmmyResearchPhase } from "@overlay/shared";
import { sendEmmyHookTurnWithFallback } from "../openclaw/openclaw-webhook.js";
import { runGeneralChatTurn, BothAbosLimitedError, bothLimitedNote } from "./general-chat-turn.js";
import { isModelTurnFailure, modelFailureNote } from "../openclaw/openclaw-chat-completions.js";
import { abortGatewaySession } from "../openclaw/openclaw-session-control.js";
import { saveEmmyAttachments, attachmentsDir } from "./emmy-attachments.js";
import { resolveSafePath, UnsafePathError } from "../files/safe-path.js";
import { indexMessageForMemory, retrieveMemory, purgeMessagesFromMemory } from "./emmy-memory.js";
import { buildEmmyTurnMessage, buildEmmyChatCompletionsMessage, sessionKeyFor, turnModelFor } from "./emmy-turn-message.js";
import { getModelOverride } from "../system/model-override.js";
import { ABO_MODELS, aboOfModel, otherAbo } from "./abo-state.js";
import { resolveChatRouting, type ResolvedChatRouting } from "./model-routing.js";
import { getClaudeLimit, noteTurnDispatched, noteAnsweredModel } from "./claude-limit-state.js";
import { resetGeneralChat } from "./emmy-conversation-reset.js";
import { getTasksPanel } from "./tasks-panel.js";
import {
  listBackgroundJobs,
  hideBackgroundJob,
  hideFinishedBackgroundJobs,
  requestBackgroundJobStart,
  JobActionError,
} from "./background-jobs.js";

// CRUD + reads (normal JSON body limit, mounted under protectedApi).
export const emmyRouter = Router();

// Message send + attachment download (its own larger JSON body limit, mounted
// earlier in server.ts at /api/emmy/chats — base64 attachments run ~33%
// bigger than the raw file, same split ideachat uses).
export const emmySendRouter = Router();

async function broadcastChats(): Promise<void> {
  publishEmmyChats(await listChats());
}

// ---- reads + CRUD -----------------------------------------------------------

emmyRouter.get("/chats", async (_req, res) => {
  res.json(await listChats());
});

emmyRouter.get("/chats/:id/messages", async (req, res) => {
  const chat = await getChat(req.params.id);
  if (!chat) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json(await listMessages(req.params.id));
});

/** What Emmy is busy with right now; the same list the /ws/emmy socket pushes. */
emmyRouter.get("/activity", (_req, res) => {
  res.json(listActivities());
});

// Standing delegated tasks (workspace tasks/<slug>/) for the sidebar "Aufgaben"
// panel. Served from a sanitized snapshot written by a cron job running as the
// aaron user — see tasks-panel.ts.
emmyRouter.get("/tasks", async (_req, res) => {
  res.json(await getTasksPanel());
});

// Background Claude workers (data/emmy-jobs/*.json) for the "Hintergrund" strip.
// Pure file reads — must never trigger an LLM call.
emmyRouter.get("/jobs", async (_req, res) => {
  res.json(await listBackgroundJobs());
});

// Aaron's two buttons: hide finished jobs, start paused/stopped ones. Both only
// create empty marker files in the registry; every reply is the fresh list.
async function jobAction(res: Response, action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
    res.json(await listBackgroundJobs());
  } catch (err) {
    if (err instanceof JobActionError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    console.error("[emmy/jobs] action failed:", err);
    res.status(500).json({ error: "Das hat nicht geklappt – bitte Emmy im Chat fragen." });
  }
}

emmyRouter.post("/jobs/hide-finished", async (_req, res) => {
  await jobAction(res, () => hideFinishedBackgroundJobs());
});

emmyRouter.post("/jobs/:unit/hide", async (req, res) => {
  await jobAction(res, () => hideBackgroundJob(req.params.unit));
});

emmyRouter.post("/jobs/:unit/start", async (req, res) => {
  await jobAction(res, () => requestBackgroundJobStart(req.params.unit));
});

// ---- topic windows --------------------------------------------------------
// Free-floating reference windows on the home screen. Persisted so they
// survive reloads; the /ws/emmy socket pushes the whole list on any change.

async function broadcastTopicWindows(): Promise<void> {
  publishEmmyTopicWindows(await listTopicWindows());
}

const topicWindowCreateSchema = z.object({
  title: z.string().max(200),
  content: z.string(),
  x: z.number().optional(),
  y: z.number().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
});

const topicWindowPatchSchema = z.object({
  title: z.string().max(200).optional(),
  content: z.string().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  minimized: z.boolean().optional(),
});

emmyRouter.get("/topic-windows", async (_req, res) => {
  res.json(await listTopicWindows());
});

emmyRouter.post("/topic-windows", async (req, res) => {
  const parsed = topicWindowCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const win = await createTopicWindow(parsed.data);
  await broadcastTopicWindows();
  res.status(201).json(win);
});

emmyRouter.patch("/topic-windows/:id", async (req, res) => {
  const parsed = topicWindowPatchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const win = await patchTopicWindow(req.params.id, parsed.data);
  if (!win) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await broadcastTopicWindows();
  res.json(win);
});

emmyRouter.delete("/topic-windows/:id", async (req, res) => {
  const ok = await deleteTopicWindow(req.params.id);
  if (!ok) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await broadcastTopicWindows();
  res.status(204).end();
});

const createSchema = z.object({
  kind: z.enum(["general", "task"]).default("task"),
  title: z.string().max(200).optional(),
});

emmyRouter.post("/chats", async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const title = parsed.data.title ?? "Neue Aufgabe";
  // First guess from the title alone; refined once the first message arrives.
  const classification =
    parsed.data.kind === "task" ? { ...classifyTask(title), categorySource: "auto" as const } : undefined;
  const chat = await createChat(parsed.data.kind, title, classification);
  await broadcastChats();
  res.status(201).json(chat);
});

/**
 * The schedule fields that go with an explicitly picked category. Explicit
 * values in the same request always win; `null` means "clear this field".
 */
function defaultsForCategory(
  category: EmmyCategory | undefined,
  existing: EmmyChat | undefined,
  dueAt: string | null | undefined,
  intervalHours: number | null | undefined,
): { dueAt?: string | null; intervalHours?: number | null } {
  if (category === undefined) return { dueAt, intervalHours };
  if (category === "research") {
    return {
      dueAt: dueAt ?? existing?.dueAt ?? new Date(Date.now() + DEFAULT_RESEARCH_WINDOW_HOURS * 3_600_000).toISOString(),
      intervalHours: null,
    };
  }
  if (category === "recurring") {
    return { dueAt: null, intervalHours: intervalHours ?? existing?.intervalHours ?? DEFAULT_INTERVAL_HOURS };
  }
  return { dueAt: null, intervalHours: null };
}

const patchSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  status: z.enum(["open", "in_progress", "done"]).optional(),
  category: z.enum(["instant", "research", "recurring"]).optional(),
  dueAt: z.string().datetime().nullable().optional(),
  intervalHours: z.number().positive().max(24 * 365).nullable().optional(),
  /** Manual override of Emmy's self-reported research completion mode — see EmmyChat.sourceBound. */
  sourceBound: z.boolean().nullable().optional(),
});

emmyRouter.patch("/chats/:id", async (req, res) => {
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const { category, dueAt, intervalHours, ...rest } = parsed.data;
  const existing = await getChat(req.params.id);
  // Categories describe tasks; the general chat never carries one.
  const isTask = existing?.kind === "task";
  const updated = await updateChat(req.params.id, {
    ...rest,
    // A hand-picked category is final: it pins categorySource so neither the
    // classifier nor Emmy re-guesses it later.
    ...(isTask && category !== undefined ? { category, categorySource: "manual" as const } : {}),
    // Each category is defined by its schedule field, so switching into one
    // fills the missing field with a default and switching out drops both —
    // a "sofort" task must not keep a stale deadline lying around.
    ...(isTask ? defaultsForCategory(category, existing, dueAt, intervalHours) : {}),
  });
  if (!updated) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await broadcastChats();
  res.json(updated);
});

/**
 * Clears a conversation. Task chats leave the list, the general chat is
 * emptied and stays — either way the history moves to the archive rather than
 * being destroyed (see deleteChat), and the attachment files stay on disk
 * because the archived messages still point at them.
 */
emmyRouter.delete("/chats/:id", async (req, res) => {
  const ok = await deleteChat(req.params.id);
  if (!ok) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  markIdle(req.params.id);
  await broadcastChats();
  res.json({ ok: true, archived: true, cleared: req.params.id === GENERAL_CHAT_ID });
});

/**
 * Aborts the chat's currently running Gateway turn (both dispatch paths use
 * the same per-chat sessionKey, see sessionKeyFor). Checked against
 * isWorking(), not just attempted blindly: a stop on an already-idle chat
 * must not conjure up an "Abgebrochen…" message for a turn that already
 * finished and answered on its own.
 */
emmyRouter.post("/chats/:id/stop", async (req, res) => {
  const chat = await getChat(req.params.id);
  if (!chat) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (!isWorking(chat.id)) {
    res.status(409).json({ error: "not_working" });
    return;
  }
  try {
    await abortGatewaySession(sessionKeyFor(chat.id));
  } catch (err) {
    console.error(`[emmy] stop for chat ${chat.id} failed: ${(err as Error).message}`);
    res.status(502).json({ error: "stop_failed", message: (err as Error).message });
    return;
  }
  markIdle(chat.id);
  const note = await appendMessage(chat.id, "emmy", "Abgebrochen auf deinen Wunsch.");
  publishEmmyMessage(note);
  res.json({ ok: true });
});

// ---- archive ----------------------------------------------------------------

emmyRouter.get("/archive", async (_req, res) => {
  res.json(await listArchive());
});

emmyRouter.get("/archive/:id", async (req, res) => {
  const entry = await getArchiveEntry(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  res.json(entry);
});

/** The only way to really lose a conversation — takes its attachment files with it. */
emmyRouter.delete("/archive/:id", async (req, res) => {
  const entry = await getArchiveEntry(req.params.id);
  if (!entry) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  await purgeArchiveEntry(req.params.id);
  // Only this entry's own files: the directory is shared with the live chat of
  // the same id (and with other archived entries of it), so it must survive.
  const dir = attachmentsDir(entry.chat.id);
  for (const attachment of entry.messages.flatMap((m) => m.attachments ?? [])) {
    await fs.rm(path.join(dir, attachment.filename), { force: true }).catch(() => {});
  }
  await purgeMessagesFromMemory(entry.messages.map((m) => m.id));
  res.json({ ok: true });
});

// ---- send a message (with optional attachments) -----------------------------

/** Best-effort short sidebar label from a free-text research request. */
function deriveResearchTaskTitle(text: string): string {
  const cleaned = text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(hey |hi |hallo )?emmy[,:]?\s+/i, "")
    .replace(/^(kannst du|könntest du|koenntest du|würdest du|wuerdest du|mach mal|mach|starte|bitte)\s+/i, "")
    // 2026-09-14: the verb was stripped but the pronoun/politeness tail after it
    // was not, so "Mach mir bitte eine tiefe Recherche zum Thema X" became the
    // sidebar title "Mir bitte eine tiefe Recherche zum Thema X". Strip the
    // leftover filler and the "do a research on" formula itself, so the title
    // is the actual topic.
    .replace(/^(mir|uns|mal|bitte|doch|kurz|nochmal)\s+/gi, "")
    .replace(/^(bitte|mal)\s+/i, "")
    .replace(
      /^(eine?n?\s+)?(tiefe[nrs]?|ausführliche[nrs]?|gründliche[nrs]?|umfassende[nrs]?)?\s*(recherche|analyse|untersuchung|vergleich)\s*(zum thema|zu(m|r)?|über|ueber|von|betreffend)?\s+/i,
      "",
    );
  const firstClause = cleaned.split(/(?<=[.!?])\s|\s[–—-]\s|\b(?:in ?dem|und dann|damit wir|sodass|so dass)\b/i)[0] || cleaned;
  const clipped = firstClause.length > 64 ? `${firstClause.slice(0, 61).trimEnd()}…` : firstClause;
  return clipped.charAt(0).toUpperCase() + clipped.slice(1) || "Recherche";
}

/**
 * Deterministic (no model call) question asking for the two things Aaron
 * wants pinned down before any research time gets spent: the concrete goal
 * and the time budget. He flagged 2026-08-30 and again 2026-09-13 that
 * research/checks started too eagerly off a keyword match, without either
 * being confirmed first — see askResearchClarificationInPlace below and
 * memory/emmy-deep-research-flow.md.
 */
function buildResearchClarifyingQuestion(title: string, explicitDueLabel: string | null): string {
  const deadlineLine = explicitDueLabel
    ? `2. Zeitfenster: ich hab „${explicitDueLabel}“ aus deiner Nachricht rausgelesen — passt das, oder brauchst du mehr/weniger Zeit?`
    : `2. Wie viel Zeit hab ich dafür? Ohne eine genannte Deadline fang ich nicht mit einem stillen Default an.`;
  return [
    `Bevor ich loslege, zwei Eckdaten für „${title}“:`,
    `1. Was genau soll ich herausfinden — was ist das Ziel, worauf kommt es dir an?`,
    deadlineLine,
    `Schreib's kurz hier rein, dann starte ich direkt los.`,
  ].join("\n");
}

/**
 * A research request typed into a non-research chat. The goal + time budget are
 * clarified RIGHT HERE, in the chat Aaron is actually looking at, and no task
 * chat is created yet — `pendingResearch` just records what it would be called.
 * His next message in this chat answers the question and only then creates and
 * dispatches the task (see the pendingResearch branch in the send handler).
 *
 * 2026-09-14, Aaron: "Die Fragen werden nicht vorab im Chat geklärt was wichtig
 * für die Recherche ist, sondern im Recherchefenster selbst, obwohl ich auf die
 * Fragen gar nicht antworten kann." The old flow spun the task off immediately
 * and asked inside it, so the question sat in a window he had not opened —
 * while the sidebar already showed a task that looked like it had started.
 * Clarify first, create second.
 *
 * Returns the message as stored in this chat (what the POST responds with).
 */
async function askResearchClarificationInPlace(origin: EmmyChat, text: string): Promise<EmmyMessage> {
  const title = deriveResearchTaskTitle(text);

  const inOrigin = await appendMessage(origin.id, "me", text);
  publishEmmyMessage(inOrigin);
  void indexMessageForMemory(inOrigin, origin.title).catch(() => {});

  await updateChat(origin.id, {
    pendingResearch: { title, seedText: text, askedAt: new Date().toISOString() },
  });

  const explicitDue = detectDueAt(text.toLowerCase(), new Date());
  const explicitDueLabel = explicitDue
    ? explicitDue.toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" })
    : null;
  const question = await appendMessage(
    origin.id,
    "emmy",
    buildResearchClarifyingQuestion(title, explicitDueLabel),
  );
  publishEmmyMessage(question);
  await broadcastChats();
  return inOrigin;
}

const sendSchema = z.object({
  text: z.string().max(8_000).optional(),
  /** Set by the "Abschlussdokument erstellen" button — asks for a final, comprehensive write-up instead of a normal reply. */
  requestFinalDocument: z.boolean().optional(),
  attachments: z
    .array(
      z.object({
        dataBase64: z.string().min(1),
        mimeType: z.string().min(1),
        originalName: z.string().min(1).max(255),
      }),
    )
    .max(10)
    .optional(),
});

emmySendRouter.post("/:id/messages", async (req, res) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request", details: parsed.error.issues });
    return;
  }
  const text = (parsed.data.text ?? "").trim();
  const attachmentInputs = parsed.data.attachments ?? [];
  if (!text && attachmentInputs.length === 0) {
    res.status(400).json({ error: "empty_message" });
    return;
  }

  const loadedChat = await getChat(req.params.id);
  if (!loadedChat) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  // Reassignable: answering an in-place research clarification below switches
  // the rest of this request over to the freshly created task chat.
  let chat: EmmyChat = loadedChat;

  // "/neu" (or /new, /reset): deliberately end the main conversation — digest
  // it to memory, archive the transcript, start blank. The command itself is
  // never stored as a message. Only meaningful for the general chat; a task
  // chat *is* its task, so there it just answers with a hint.
  if (/^\/(neu|new|reset)$/i.test(text) && attachmentInputs.length === 0) {
    if (chat.kind !== "general") {
      const hint = await appendMessage(chat.id, "emmy", "„/neu“ leert nur den Allgemein-Chat.");
      publishEmmyMessage(hint);
      res.status(200).json({ ok: true, cleared: false });
      return;
    }
    const result = await resetGeneralChat();
    res.status(200).json({ ok: true, cleared: result.cleared, messageCount: result.messageCount });
    return;
  }

  // Aaron is answering the goal/time-budget question that was asked right here
  // (see pendingResearch on EmmyChat). Only now does the task chat get created
  // — and from here on this request runs against that task, so the normal path
  // below builds the seed turn, the dueAt and the dispatch exactly as it would
  // for a research chat that had been clarified in place.
  if (chat.pendingResearch && text) {
    const pending = chat.pendingResearch;
    if (isResearchDeclined(text)) {
      // Dropped: his message is just a normal message in this chat.
      await updateChat(chat.id, { pendingResearch: null });
      chat = { ...chat, pendingResearch: undefined };
      const dropped = await appendMessage(chat.id, "me", text);
      publishEmmyMessage(dropped);
      const ack = await appendMessage(chat.id, "emmy", "Alles klar, dann lasse ich das — keine Recherche angelegt.");
      publishEmmyMessage(ack);
      await broadcastChats();
      res.status(201).json(dropped);
      return;
    }
    const task = await createChat("task", pending.title, {
      category: "research",
      researchPhase: "clarifying",
      categorySource: "auto",
    });
    // The original request seeds the new task so it carries the actual topic,
    // not just the answer to the clarifying question.
    const seed = await appendMessage(task.id, "me", pending.seedText);
    publishEmmyMessage(seed);
    void indexMessageForMemory(seed, task.title).catch(() => {});
    await updateChat(chat.id, { pendingResearch: null });
    const pointer = await appendMessage(
      chat.id,
      "emmy",
      `Alles klar — das läuft ab jetzt als eigene Aufgabe „${pending.title}" in der Seitenleiste.`,
    );
    publishEmmyMessage(pointer);
    chat = task;
    await broadcastChats();
  }

  let saved: Awaited<ReturnType<typeof saveEmmyAttachments>>;
  try {
    saved = await saveEmmyAttachments(chat.id, attachmentInputs);
  } catch (err) {
    res.status(400).json({ error: "attachment_failed", message: (err as Error).message });
    return;
  }

  // Fetched once, before this turn's own message exists yet, and reused for
  // both the classifier below and the recent-history/memory-exclusion context
  // further down — otherwise the tier-1 window would include the message
  // currently being sent.
  const priorMessages = await listMessages(chat.id);

  // The title alone is often too terse to classify well ("Server"), so the
  // first message re-decides — but never against a category Aaron pinned.
  const isFirstMessage = priorMessages.length === 0;
  let category = chat.category;
  const freshTaskClassify = chat.kind === "task" && isFirstMessage && chat.categorySource !== "manual" && !!text;
  if (freshTaskClassify) {
    const classification = classifyTask(`${chat.title}\n${text}`);
    if (classification.category === "research" && attachmentInputs.length === 0) {
      // Same "ask goal + time budget before spending a turn" gate as
      // askResearchClarificationInPlace below — a fresh task chat's first message can
      // classify as research just as easily as a spun-off one. Don't persist
      // classifyTask's silent default dueAt; wait for Aaron's answer instead.
      await updateChat(chat.id, { category: "research", researchPhase: "clarifying", categorySource: "auto", dueAt: null });
      const seeded = await appendMessage(chat.id, "me", text, saved);
      publishEmmyMessage(seeded);
      void indexMessageForMemory(seeded, chat.title).catch(() => {});
      const explicitDue = detectDueAt(text.toLowerCase(), new Date());
      const explicitDueLabel = explicitDue
        ? explicitDue.toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" })
        : null;
      const question = await appendMessage(chat.id, "emmy", buildResearchClarifyingQuestion(chat.title, explicitDueLabel));
      publishEmmyMessage(question);
      await broadcastChats();
      res.status(201).json(seeded);
      return;
    }
    await updateChat(chat.id, { ...classification, categorySource: "auto" });
    category = classification.category;
  }

  // A deep-research request typed *outside* a fresh research task — in the
  // general chat, or as a follow-up in an instant/recurring chat or a
  // research chat that has already moved on to discussion — is spun off into
  // its own task chat. That puts it in the sidebar with a deadline and, just
  // as importantly, runs it in an isolated agent session so later chatter in
  // this chat can no longer abort the hours-long research turn (which is what
  // silently killed the run on 2026-08-28). Skipped when the message carries
  // attachments (they live under this chat's id and would 404 from a new one)
  // and when the fresh-task classifier above already handled it.
  const activeResearchHere =
    chat.kind === "task" && chat.category === "research" && chat.researchPhase !== "discussion";
  if (
    text &&
    attachmentInputs.length === 0 &&
    !freshTaskClassify &&
    !activeResearchHere &&
    classifyTask(text).category === "research"
  ) {
    const inOrigin = await askResearchClarificationInPlace(chat, text);
    res.status(201).json(inOrigin);
    return;
  }

  // Aaron just answered the clarifying question posted above (or by
  // askResearchClarificationInPlace) — this message supplies the goal + time budget, so
  // only now does the real (quota-spending, potentially hours-long) research
  // turn get dispatched, with a real dueAt instead of a silent default.
  const startingResearchTurn = category === "research" && chat.researchPhase === "clarifying";
  if (startingResearchTurn) {
    const explicit = text ? detectDueAt(text.toLowerCase(), new Date()) : undefined;
    const dueAt = explicit ?? new Date(Date.now() + DEFAULT_RESEARCH_WINDOW_HOURS * 3_600_000);
    await updateChat(chat.id, { researchPhase: "deep_research", dueAt: dueAt.toISOString() });
    chat.researchPhase = "deep_research";
    chat.dueAt = dueAt.toISOString();
  }

  // The OpenClaw session for this chat already carries the conversation, so
  // re-quoting the whole recent history into every turn is mostly wasted
  // tokens (it noticeably inflated the per-message cost vs. a terminal
  // session — see EMMY_MEMORY_RECENT_MESSAGES note in .env). Send the full
  // window only on the first message; after that a 2-message tail is enough
  // to survive a compaction that just happened. Same for the cross-chat
  // memory search: valuable when a conversation opens, redundant to re-run
  // per follow-up.
  // A research turn starting out of "clarifying" is the first turn ever sent
  // to this chat's isolated OpenClaw session (askResearchClarificationInPlace/the
  // fresh-task branch above never dispatched one) even though the chat's own
  // message list already has entries (the seed request + the clarifying
  // Q&A) — so it needs the full-context, isFirstMessage treatment regardless
  // of what isFirstMessage above computed off priorMessages.length.
  const effectiveIsFirstMessage = startingResearchTurn ? true : isFirstMessage;
  const recentMessages = effectiveIsFirstMessage
    ? priorMessages.slice(-config.EMMY_MEMORY_RECENT_MESSAGES)
    : priorMessages.slice(-2);
  const memoryHits = effectiveIsFirstMessage
    ? await retrieveMemory(text, new Set(recentMessages.map((m) => m.id)))
    : [];

  // Saved + broadcast before the outbound turn is even attempted — a failed
  // hand-off to OpenClaw must not make the message vanish from the chat; it
  // just shows as "not delivered".
  const displayText = text || (saved.length === 1 ? saved[0].originalName : `${saved.length} Dateien`);
  const message = await appendMessage(chat.id, "me", displayText, saved);
  publishEmmyMessage(message);
  await broadcastChats();
  // Best-effort and unawaited: a slow/absent Ollama must never delay this
  // response, and this message doesn't need to retrieve itself.
  void indexMessageForMemory(message, chat.title).catch(() => {});

  const attachmentPaths = saved.map((a) => ({
    abs: path.resolve(attachmentsDir(chat.id), a.filename),
    name: a.originalName,
  }));
  const requestFinalDocument = parsed.data.requestFinalDocument === true;

  // Aaron (2026-09-12): a research task should never quietly finish on a
  // downgraded fallback model just because both Claude accounts hit their
  // weekly limit — pause it instead and let emmy-scheduler.ts's
  // runClaudeLimitResumeTick (~15min cadence, systemd-timer-driven so it
  // survives an Overlay/gateway restart) pick it back up on Sonnet once the
  // limit clears. Scoped to the still-gathering phase only: a discussion-
  // phase follow-up is a live conversation Aaron is waiting on right now, not
  // a multi-hour deliverable, so it keeps the existing plan-only/degrade path.
  if (category === "research" && chat.researchPhase !== "discussion" && !chat.claudeLimitPausedAt && (await getClaudeLimit()).limited) {
    const pauseNote = await appendMessage(
      chat.id,
      "emmy",
      "Beide Claude-Kontingente sind gerade aufgebraucht. Ich pausiere diese Recherche, statt sie mit einem schwächeren Modell zu Ende zu bringen — sobald wieder Kapazität da ist, mache ich automatisch weiter (Prüfung alle ~15 Minuten).",
    );
    publishEmmyMessage(pauseNote);
    await updateChat(chat.id, { status: "in_progress", claudeLimitPausedAt: new Date().toISOString() });
    await broadcastChats();
    res.status(201).json(message);
    return;
  }
  // Already paused (Aaron wrote again before it resumed) — don't spam the
  // same note or waste a dispatch, the resume tick has this covered.
  if (category === "research" && chat.claudeLimitPausedAt) {
    res.status(201).json(message);
    return;
  }

  // General chat waiting on a Claude limit (both Abos were at their limit on
  // an earlier message). Still limited → just keep the message, the resume
  // tick sends everything pending together. Limit already over → send the
  // earlier pending messages along with this one right now.
  const isGeneralCompletionsChat = config.OPENCLAW_CHAT_COMPLETIONS_ENABLED && chat.kind !== "task";
  let pendingEarlier: EmmyMessage[] = [];
  if (isGeneralCompletionsChat && chat.claudeLimitPausedAt) {
    if ((await getClaudeLimit()).limited) {
      res.status(201).json(message);
      return;
    }
    const pendingFrom = chat.claudeLimitPendingFrom;
    pendingEarlier = pendingFrom ? priorMessages.filter((m) => m.role === "me" && m.at >= pendingFrom) : [];
    await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null });
  }

  // Task chats outside research/recurring get the same treatment (Aaron,
  // 23.09.): no Gemini degrade while both Abos are limited — park the
  // message, runClaudeLimitResumeTick sends it once an Abo is free.
  const isPausableTaskChat = chat.kind === "task" && category !== "research" && category !== "recurring";
  let taskPromptText = text;
  if (isPausableTaskChat && (chat.claudeLimitPausedAt || (await getClaudeLimit()).limited)) {
    if ((await getClaudeLimit()).limited) {
      if (!chat.claudeLimitPausedAt) {
        const pauseNote = await appendMessage(
          chat.id,
          "emmy",
          "Beide Claude-Abos sind gerade am Limit. Ich weiche nicht auf ein schwächeres Modell aus, sondern schicke deine Nachricht automatisch los, sobald ein Abo wieder frei ist (Prüfung alle ~15 Minuten).",
        );
        publishEmmyMessage(pauseNote);
        await updateChat(chat.id, { claudeLimitPausedAt: new Date().toISOString(), claudeLimitPendingFrom: message.at });
        await broadcastChats();
      }
      res.status(201).json(message);
      return;
    }
    // Limit already over: send what piled up during the pause along with this
    // one — the follow-up prompt only quotes a 2-message tail otherwise.
    const pendingFrom = chat.claudeLimitPendingFrom;
    const pendingTask = pendingFrom ? priorMessages.filter((m) => m.role === "me" && m.at >= pendingFrom) : [];
    if (pendingTask.length > 0) {
      taskPromptText = `[Diese Nachrichten kamen, während beide Claude-Abos am Limit waren:]\n\n${[...pendingTask.map((m) => m.text), text].join("\n\n")}`;
    }
    await updateChat(chat.id, { claudeLimitPausedAt: null, claudeLimitPendingFrom: null });
  }

  // Deterministic model routing for general + "instant" turns; research and
  // recurring keep their dedicated EMMY_RESEARCH_* / EMMY_RECURRING_* models.
  // A manual pick in the "Modelle" widget still wins outright (below). See
  // model-routing.ts. Any error here just falls back to the prior behaviour.
  const isRoutedTier = category !== "research" && category !== "recurring";
  let chatRouting: ResolvedChatRouting | null = null;
  if (isRoutedTier) {
    try {
      chatRouting = await resolveChatRouting(
        { text, isFirstMessage, hasAttachments: attachmentPaths.length > 0 },
        // General chat never degrades to Gemini/plan-only (Aaron, 19.09.:
        // "Gemini sollte nicht für den Chat benutzt werden") — with both Abos
        // at their limit it pauses and resends instead (general-chat-turn.ts).
        { claudeLimited: isGeneralCompletionsChat || isPausableTaskChat ? false : (await getClaudeLimit()).limited },
      );
    } catch {
      chatRouting = null;
    }
  }

  let prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, taskPromptText, recentMessages, category, chat.researchPhase, {
    attachmentPaths,
    memoryHits,
    requestFinalDocument,
    dueAt: chat.dueAt,
    sourceBound: chat.sourceBound,
    isFirstMessage: effectiveIsFirstMessage,
    planOnly: chatRouting?.planOnly === true,
  });
  const name = chat.kind === "task" ? `Overlay-Aufgabe: ${chat.title}` : "Overlay-Chat";

  // Remembered so the inbound reply that eventually lands can be tagged as
  // the final document — the outbound prompt alone doesn't survive the round
  // trip through the external agent turn.
  if (requestFinalDocument) {
    await updateChat(chat.id, { pendingFinalDocument: true });
  }

  // Captured before markWorking below refreshes/overwrites the activity entry:
  // if this chat was ALREADY marked busy, a turn dispatched earlier is still
  // genuinely running on the gateway (fire-and-return only means "accepted",
  // not "finished" — see openclaw-webhook.ts's sendEmmyHookTurn). OpenClaw
  // holds its session-level lock for the whole run, so firing a second turn
  // at the same sessionKey right now would just collide with that lock
  // (CronSessionLifecycleClaimError) instead of reaching Claude at all.
  // 2026-09-13: this collision used to fall into the catch block below, which
  // called markIdle() unconditionally — wiping the still-valid "arbeitet
  // daran" note for the FIRST turn. Aaron would watch the indicator vanish
  // and, on asking, get told nothing was running, while that first turn was
  // in fact still executing and answered a minute later.
  const priorTurnStillRunning = isWorking(chat.id);

  // SOFORT PING: UI sieht jetzt sofort „arbeitet daran"
  markWorking(
    chat.id,
    chatRouting?.planOnly
      ? "Claude am Limit — Gemini entwirft einen Plan, Umsetzung wartet auf Claude…"
      : undefined,
    undefined,
    category,
  );

  const turnFallbackModel: (string | undefined) | (string | undefined)[] =
    category === "research" && chat.researchPhase !== "discussion"
      ? [config.EMMY_RESEARCH_FALLBACK_MODEL || undefined, config.EMMY_RESEARCH_FALLBACK_MODEL_2 || undefined]
      : category === "recurring"
        ? config.EMMY_RECURRING_FALLBACK_MODEL || undefined
        : chatRouting
          ? chatRouting.fallbacks
          : undefined;
  // Manueller Modell-Override aus dem "Modelle"-Widget (Roadmap 5, Übergang):
  // gilt nur für den normalen Chat, nicht für Recherche/wiederkehrende Checks —
  // die behalten ihre eigenen Modelle. Ist ein Override gesetzt, ersetzt er
  // sowohl das Turn-Modell als auch die Fallback-Kette (Aaron will genau DAS
  // Modell, kein automatisches Weiterreichen) und schlägt das Routing.
  const manualOverride =
    category === "research" || category === "recurring" ? null : await getModelOverride();
  // Since 2026-11-15 a pick of one of the two Claude Abos means "this Abo goes
  // first, the other one steps in at a limit" here too (same meaning the
  // general chat has had since 2026-09-22) — before, it pinned the turn to
  // that one Abo with no fallback at all, so a task chat simply failed while
  // the other Abo was free. Any other pick stays an exact, no-fallback choice.
  const overrideAbo = aboOfModel(manualOverride);
  const routedModel =
    (overrideAbo ? ABO_MODELS[overrideAbo] : manualOverride) ??
    (chatRouting ? chatRouting.model : turnModelFor(category, chat.researchPhase)) ??
    undefined;
  const routedFallback: (string | undefined) | (string | undefined)[] = overrideAbo
    ? [ABO_MODELS[otherAbo(overrideAbo)]]
    : manualOverride
      ? undefined
      : turnFallbackModel;

  // Turn is out: a research task whose gathering phase is still open now
  // counts as "running" for the sidebar — persisted so the row survives an
  // Overlay restart and the gap before the first progress ping. Cleared when
  // the summary lands (emmy-inbound.routes.ts) or Aaron marks it done.
  const markChatInProgressIfResearch = async () => {
    if (
      chat.kind === "task" &&
      category === "research" &&
      chat.researchPhase !== "discussion" &&
      chat.status !== "in_progress"
    ) {
      await updateChat(chat.id, { status: "in_progress" });
      await broadcastChats();
    }
  };

  // noteTurnDispatched lives right next to the actual send (not earlier) so
  // it reflects the model of the turn that really went out — relevant below,
  // where a busy chat can defer that send by several retries.
  // Feature-flagged /v1/chat/completions path (2026-09-15, see
  // tasks/overlay-chat-completions-migration/PLAN.md): general chat only,
  // and only outside the Claude-limit plan-only degrade — that path relies
  // on the model self-reporting a claudeResetHint via the hooks callback
  // protocol, which the completions path doesn't carry yet.
  const useChatCompletionsPath = config.OPENCLAW_CHAT_COMPLETIONS_ENABLED && chat.kind !== "task" && !chatRouting?.planOnly;

  // Set right before the actual send, cleared in the finally below once this
  // attempt settles either way — see dispatchInFlightSince's own doc comment
  // in shared/src/emmy-types.ts. Still set on a later read (Overlay itself
  // died mid-dispatch; a pm2 restart kills the whole in-memory call stack,
  // not just a connection within it, so no catch/finally in THIS attempt
  // ever gets to run) is exactly what emmy-scheduler.ts's
  // runInterruptedDispatchResumeTick looks for to retry automatically
  // instead of leaving the chat silently stuck (Aaron, 2026-10-11 night).
  const dispatch = async () => {
    // message.at, not new Date(): runInterruptedDispatchResumeTick resends
    // every "me" message with `at >= dispatchInFlightSince`. A fresh
    // timestamp here lands a few hundred ms to a couple seconds AFTER
    // message.at (appendMessage already ran above, with routing/memory
    // lookups in between) — just enough for the >= filter to exclude the
    // very message this dispatch is for, so a restart mid-dispatch resumed
    // zero messages, cleared the stuck marker, and left Aaron with no
    // reply and no error note (2026-10-28, Aaron: "ich habe nur geschrieben
    // 'machen wir weiter' ... gespeichert, aber nicht gesendet"). Using the
    // message's own timestamp guarantees it is always included.
    await updateChat(chat.id, { dispatchInFlightSince: message.at });
    try {
      await dispatchOnce();
    } finally {
      await updateChat(chat.id, { dispatchInFlightSince: null });
    }
  };

  const dispatchOnce = async () => {
    await noteTurnDispatched(chat.id, routedModel);
    if (useChatCompletionsPath) {
      try {
        // Messages still pending from a Claude-limit pause go out together
        // with this one, oldest first.
        const turnText =
          pendingEarlier.length > 0
            ? `[Diese Nachrichten kamen, während beide Claude-Abos am Limit waren:]\n\n${[...pendingEarlier.map((m) => m.text), text].join("\n\n")}`
            : text;
        const ccMessage = buildEmmyChatCompletionsMessage(turnText, memoryHits, {
          isFirstMessage: effectiveIsFirstMessage,
          attachmentPaths,
        });
        const pendingIds = new Set(pendingEarlier.map((m) => m.id));
        const result = await runGeneralChatTurn({
          chatId: chat.id,
          chatTitle: chat.title,
          sessionKey: sessionKeyFor(chat.id),
          message: ccMessage,
          history: priorMessages.filter((m) => !pendingIds.has(m.id)),
          onGatewayRestart: () =>
            markWorking(chat.id, "Gateway wurde neu gestartet — ich schicke deine Nachricht nochmal…", undefined, category),
        });
        await noteAnsweredModel(chat.id, result.model, undefined);
        markIdle(chat.id);
        return;
      } catch (err) {
        if (err instanceof BothAbosLimitedError) {
          // Not an error for Aaron: park the message(s) and let the resume
          // tick send them once an Abo is back.
          await updateChat(chat.id, {
            claudeLimitPausedAt: new Date().toISOString(),
            claudeLimitPendingFrom: pendingEarlier[0]?.at ?? message.at,
          });
          const note = await appendMessage(chat.id, "emmy", bothLimitedNote(err));
          publishEmmyMessage(note);
          markIdle(chat.id);
          await broadcastChats();
          return;
        }
        if (isModelTurnFailure(err)) {
          // The model chain itself failed on this turn — the hooks path would
          // hit the same wall, only silently (see isModelTurnFailure).
          const reason = (err as Error).message;
          console.error(`[emmy] chat/completions turn for ${chat.id} failed in the model chain, not retrying via hooks: ${reason}`);
          const note = await appendMessage(
            chat.id,
            "emmy",
            modelFailureNote(reason),
          );
          publishEmmyMessage(note);
          markIdle(chat.id);
          if (requestFinalDocument) await updateChat(chat.id, { pendingFinalDocument: false });
          return;
        }
        // Fall through to the hooks path below — same reasoning as PLAN.md
        // phase 3's "Fallback bei Streamabbruch": a broken completions call
        // must not just fail the message outright while the proven path
        // still works.
        console.error(
          `[emmy] chat/completions turn for ${chat.id} failed, falling back to hooks path: ${(err as Error).message}`,
        );
        // `prompt` above was built for the warm chat/completions session
        // (recentMessages trimmed to slice(-2), isFirstMessage mostly false
        // past message #1 — "the model already has this in its own
        // context"). None of that holds for the hooks fallback: it's a
        // separate session that never saw this conversation, so that thin
        // prompt reads as the amnesic/terse replies Aaron has repeatedly
        // reported (memory/overlay-chat-completions-resume-bug.md) no
        // matter what actually broke the completions call. Rebuild it with
        // a generous history slice and isFirstMessage forced true (full
        // instructions + memory hits), independent of effectiveIsFirstMessage.
        const fallbackRecentMessages = priorMessages.slice(-config.EMMY_HOOKS_FALLBACK_RECENT_MESSAGES);
        const fallbackMemoryHits = memoryHits.length > 0 ? memoryHits : await retrieveMemory(text, new Set(fallbackRecentMessages.map((m) => m.id)));
        prompt = buildEmmyTurnMessage(chat.title, chat.kind, chat.id, taskPromptText, fallbackRecentMessages, category, chat.researchPhase, {
          attachmentPaths,
          memoryHits: fallbackMemoryHits,
          requestFinalDocument,
          dueAt: chat.dueAt,
          sourceBound: chat.sourceBound,
          isFirstMessage: true,
          planOnly: chatRouting?.planOnly === true,
        });
      }
    }
    await sendEmmyHookTurnWithFallback(
      sessionKeyFor(chat.id),
      name,
      prompt,
      routedModel,
      routedFallback,
    );
    // Fire-and-return: a resolved call above only means OpenClaw accepted the
    // turn, not that it will ever answer — see emmy-run-watchdog.ts. Research
    // keeps its own, more patient watchdog (emmy-scheduler.ts) instead; this
    // one is tuned for "dead within tens of seconds", which would wrongly
    // flag a normal multi-hour research run as dead.
    if (category !== "research") watchHookTurn(chat.id);
  };

  if (priorTurnStillRunning) {
    // Don't race the still-running turn's session lock. Aaron's message is
    // already saved and visible either way (see appendMessage above) — this
    // only governs when the actual OpenClaw turn goes out. Retries are spaced
    // out and capped; if the earlier turn never clears (genuinely stuck, not
    // just slow), say so instead of silently dropping this message.
    void (async () => {
      const retryDelaysMs = [10_000, 30_000, 60_000, 120_000];
      for (const delayMs of retryDelaysMs) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (isWorking(chat.id)) continue;
        try {
          await dispatch();
          await markChatInProgressIfResearch();
          return;
        } catch (err) {
          console.error(`[emmy] deferred dispatch for chat ${chat.id} failed: ${(err as Error).message}`);
        }
      }
      const note = await appendMessage(
        chat.id,
        "emmy",
        "Deine Nachricht ist gespeichert, aber ich komme nicht dazu, sie loszuschicken — die vorherige Antwort hier hängt offenbar fest. Bitte kurz nachschauen bzw. nochmal schreiben.",
      );
      publishEmmyMessage(note);
      if (requestFinalDocument) await updateChat(chat.id, { pendingFinalDocument: false });
    })();
  } else {
    try {
      await dispatch();
    } catch (err) {
      // Kein anderer Turn dieses Chats lief gerade — nur dann bei einem echten
      // Fehler wieder auf „idle" setzen.
      markIdle(chat.id);
      // The turn never made it out, so no reply will land on /api/emmy/inbound
      // to consume this flag — leaving it set would wrongly tag the next
      // unrelated reply as the final document.
      if (requestFinalDocument) await updateChat(chat.id, { pendingFinalDocument: false });
      // A failed dispatch must be visible IN the chat, not only in this HTTP
      // response. sendEmmyHookTurnWithFallback can run for many minutes before
      // the whole model chain gives up (13.09.: 618s, then
      // "FallbackSummaryError: All models failed"), by which point the
      // browser request is long gone — iPad asleep, tab switched, proxy
      // timeout. The 502 then lands nowhere and the chat just sat on
      // "arbeitet daran…" until the 60-minute general-chat stale sweep,
      // which read as OpenClaw having silently swallowed the message.
      // The deferred branch above already posts a real message; this one
      // has to do the same. See memory/offene-faeden-2026-09.md.
      const reason = (err as Error).message;
      const allModelsDown = /all models failed|rate.?limit|session limit|quota|RESOURCE_EXHAUSTED/i.test(reason);
      const note = await appendMessage(
        chat.id,
        "emmy",
        allModelsDown
          ? `Deine Nachricht ist gespeichert, aber der Turn kam nicht durch — gerade sind offenbar alle Modelle/Abos ausgelastet. Sobald wieder Kapazität da ist, einfach nochmal schreiben.\n\n(Technisch: ${reason})`
          : `Deine Nachricht ist gespeichert, aber ich konnte sie nicht an OpenClaw übergeben.\n\n(Technisch: ${reason})`,
      );
      publishEmmyMessage(note);
      res.status(502).json({ error: "openclaw_send_failed", message: reason, saved: message });
      return;
    }
    await markChatInProgressIfResearch();
  }

  res.status(201).json(message);
});

// ---- attachment download ----------------------------------------------------

emmySendRouter.get("/:id/attachments/:filename", async (req, res) => {
  // Archived messages count too: clearing a chat keeps its history readable,
  // and a history with dead image links would not be kept, only listed.
  const messages = [...(await listMessages(req.params.id)), ...(await listArchivedMessages(req.params.id))];
  // Only ever serves a filename already recorded on this chat (server-
  // generated in saveEmmyAttachments), so the URL segment can't request an
  // arbitrary path even before resolveSafePath re-checks it.
  const attachment = messages.flatMap((m) => m.attachments ?? []).find((a) => a.filename === req.params.filename);
  if (!attachment) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    const target = await resolveSafePath(attachmentsDir(req.params.id), attachment.filename);
    res.type(attachment.mimeType);
    res.sendFile(target);
  } catch (err) {
    if (err instanceof UnsafePathError) {
      res.status(400).json({ error: "unsafe_path" });
      return;
    }
    res.status(404).json({ error: "not_found" });
  }
});
