// Message + chat envelopes for the Emmy multi-chat app.
//
// The app is modelled on the Claude app: one always-present general chat plus
// any number of task chats, each of which maps to its own isolated OpenClaw
// session (sessionKey "agent:main:overlay:<chatId>") so Emmy keeps separate
// context per task. Replies come back in via /api/emmy/inbound tagged with
// the originating chatId (see emmy-inbound.routes.ts).

export type EmmyChatKind = "general" | "task";

/** Only meaningful for task chats; general chats ignore it. */
export type EmmyTaskStatus = "open" | "in_progress" | "done";

/**
 * How a task is meant to be worked on — assigned automatically when a task
 * chat is created (see emmy-categorize.ts) and correctable by hand or by Emmy:
 * - "instant"   — kurz, sofort erledigen
 * - "research"  — tiefere Recherche innerhalb eines Zeitfensters (dueAt)
 * - "recurring" — wiederkehrender Check im Intervall (intervalHours)
 */
export type EmmyCategory = "instant" | "research" | "recurring";

/** "auto" = keyword classifier or Emmy herself; "manual" = Aaron picked it, never re-guessed. */
export type EmmyCategorySource = "auto" | "manual";

/**
 * Only meaningful for `category === "research"`:
 * - "clarifying" — spun off / classified as research, but no turn has been
 *   dispatched yet: Emmy posted a deterministic question asking for the exact
 *   goal and time budget and is waiting on Aaron's reply before spending any
 *   model time (see spinOffResearchTask in emmy.routes.ts — Aaron flagged
 *   2026-08-30 and again 2026-09-13 that research/checks started too eagerly
 *   without confirming these first).
 * - "deep_research" (or absent) — the real research turn is running; she
 *   hasn't sent her first full answer yet, potentially for hours.
 * - "discussion" — her first answer landed. From here she answers from what
 *   she already gathered, doing only short targeted follow-up research when a
 *   question goes somewhere thin, until the final document is requested.
 */
export type EmmyResearchPhase = "clarifying" | "deep_research" | "discussion";

export interface EmmyAttachment {
  /** Sanitized on-disk filename (timestamp + random suffix + extension) — never the client-supplied name. */
  filename: string;
  /** User-facing name for display only; never used to build a filesystem path. */
  originalName: string;
  mimeType: string;
  kind: "image" | "document";
}

export interface EmmyMessage {
  id: string;
  chatId: string;
  role: "me" | "emmy";
  text: string;
  at: string;
  attachments?: EmmyAttachment[];
  /** Marks the one reply that is the requested end-of-conversation research document. */
  isFinalDocument?: boolean;
  /** Marks a reply where Emmy is asking Aaron to clarify a vague research task instead of diving in. */
  needsClarification?: boolean;
  /**
   * Which model actually produced this reply, self-reported by Emmy via
   * /api/emmy/inbound (her runtime "Current model identity", e.g.
   * "claude-sonnet-5" or "google/gemini-3.1-flash"). Only on `role: "emmy"`
   * messages, and only when she reported it — absent on older messages and
   * whenever the turn didn't include it. Feeds the sidebar "Modelle" widget's
   * "which AI answered last" line (see system-models.ts).
   */
  model?: string;
  /**
   * General chat only: short visible note that a different Claude subscription
   * answered this reply than the one before it (e.g. "Abo 2 hat übernommen —
   * Abo 1 am Limit, wieder ab 13:00"). Set by general-chat-turn.ts; purely a
   * display hint, never fed back to the model.
   */
  aboNote?: string;
  /**
   * Clickable choices rendered as chips under this reply — Emmy offering a
   * short list of next steps, or a plain either/or question, instead of
   * Aaron having to type the exact wording back. Parsed server-side out of
   * an `OPTIONS:` marker line in her raw reply (see splitOptionMarkers in
   * emmy-attachments.ts, instructions in emmy-turn-message.ts) the same way
   * `ATTACH:` lines become real attachments — never fed back to the model,
   * purely a display/input-shortcut hint. Clicking one sends its exact text
   * as Aaron's next message (see EmmyChatApp's onPickOption), so each entry
   * must stand on its own as something he could equally have typed.
   * Aaron, 2026-10-12: "Wenn du mir eine Auswahl gibst ... dann kann ich
   * diese in deiner Nachricht anklicken."
   */
  options?: string[];
}

export interface EmmyChat {
  id: string;
  kind: EmmyChatKind;
  title: string;
  status: EmmyTaskStatus;
  createdAt: string;
  updatedAt: string;
  /** Task chats only. Absent on the general chat and on chats stored before categories existed. */
  category?: EmmyCategory;
  categorySource?: EmmyCategorySource;
  /** End of the time window for "research" tasks. */
  dueAt?: string;
  /**
   * Research-only: true when the task is bound to one specific, named source
   * (a URL/channel/document/repo) rather than an open topic — self-reported
   * by Emmy via /api/emmy/inbound, alongside category. Changes what "done"
   * means: the source running dry, not the time window (dueAt) being used up.
   * Absent/false = the default open-topic behaviour (multiple independent
   * sources, exploit the time window).
   */
  sourceBound?: boolean;
  /** Check cadence for "recurring" tasks. */
  intervalHours?: number;
  /** ISO timestamp of the last automatic recurring check. Only meaningful for category "recurring"; absent means it has never run. */
  lastRecurringCheckAt?: string;
  /** Running count of sources Emmy has searched for this task, self-reported via /api/emmy/inbound. */
  sourcesSearched?: number;
  /** Emmy's own 0-100 estimate of how well she now knows the topic, self-reported via /api/emmy/inbound. */
  knowledgeLevel?: number;
  /** Research-only: where in the research → discussion flow this chat currently is. */
  researchPhase?: EmmyResearchPhase;
  /** Set when Aaron asked for the final document; consumed by the next reply, which gets tagged isFinalDocument. */
  pendingFinalDocument?: boolean;
  /** ISO timestamp of the automatic "dueAt reached, what's your status?" nudge (see emmy-scheduler.ts). Set once so the check fires only once per research task, not on every scheduler tick. */
  dueCheckSentAt?: string;
  /** How many times the stalled-research watchdog has re-dispatched this task (see emmy-scheduler.ts runStalledResearchWatchdogTick). MAX_RETRIES+1 means it gave up and told Aaron. */
  researchStallRetries?: number;
  /** ISO timestamp of the last stalled-research watchdog re-dispatch — part of the "has anything happened here" staleness reference. */
  researchStallNudgedAt?: string;
  /**
   * Set instead of dispatching a turn when both Claude accounts are rate-
   * limited (see claude-limit-state.ts) and the task is one Aaron wants
   * finished on Sonnet, not silently completed on a downgraded fallback
   * model. Cleared by emmy-scheduler.ts's runClaudeLimitResumeTick once the
   * limit clears and the task is redispatched. Absent = not paused.
   */
  claudeLimitPausedAt?: string;
  /**
   * General chat only: ISO timestamp of the first of Aaron's messages that is
   * still waiting because both Claude subscriptions were rate-limited. Every
   * "me" message from this point on is resent together once one frees up
   * (emmy-scheduler.ts runClaudeLimitResumeTick). Absent = nothing waiting.
   */
  claudeLimitPendingFrom?: string;
  /**
   * ISO timestamp of the triggering "me" message, set when its dispatch
   * starts and cleared right after it settles (success or failure) — see
   * emmy.routes.ts's dispatch(). Deliberately the message's own `at`, not
   * `new Date()` at dispatch time: runInterruptedDispatchResumeTick below
   * resends every "me" message with `at >= dispatchInFlightSince`, and a
   * fresh timestamp would land strictly after the message it is meant to
   * cover (appendMessage already ran, with routing/memory lookups in
   * between) — excluding it from its own resend (2026-10-28 bug, fixed same
   * day). Still set on a later read means the clearing step never ran:
   * Overlay itself died mid-dispatch (pm2 restart; a live HTTP request and
   * the in-memory
   * call stack driving it both just vanish, with nothing left for the
   * original request to retry). Aaron, 2026-10-11 night, right after the
   * terminal got the same restart-survival treatment via tmux: "im Overlay
   * chat bekomme ich eine fehlermeldung und die Aufgabe wird abgebrochen."
   * emmy-scheduler.ts's runInterruptedDispatchResumeTick finds any chat still
   * marked this way on the next tick (including one run right at startup,
   * not just the periodic systemd one) and resends automatically — same
   * "paused, then resumed off disk-persisted state" shape as
   * claudeLimitPausedAt, for a different reason to pause. Absent = nothing
   * mid-flight.
   */
  dispatchInFlightSince?: string | null;
  /**
   * Set on the chat Aaron is actually typing in when a message classifies as
   * research: the goal + time-budget question is asked right here, and no task
   * chat exists yet. His next message in this chat supplies the answer, and
   * only then is the research task created and dispatched.
   *
   * 2026-09-14, Aaron: "Die Fragen werden nicht vorab im Chat geklärt was
   * wichtig für die Recherche ist, sondern im Recherchefenster selbst, obwohl
   * ich auf die Fragen gar nicht antworten kann." Spinning the task off first
   * and asking inside it put the question in a window he had not opened and
   * was not looking at. Clarify first, create second.
   */
  pendingResearch?: EmmyPendingResearch;
}

export interface EmmyPendingResearch {
  /** Title the task will get once it is actually created. */
  title: string;
  /** Aaron's original message — becomes the new task's seed message. */
  seedText: string;
  /** When the clarifying question was asked. */
  askedAt: string;
}

/**
 * What Emmy is doing in a chat right now. Held in memory only (a restart means
 * no turn we know about is in flight), set when a turn is handed to OpenClaw
 * and cleared when the reply arrives — Emmy can also push her own progress
 * notes through /api/emmy/inbound while she works.
 */
/**
 * What the Gateway itself shows about a running turn, refreshed every few
 * seconds by the server (emmy-pulse.ts). Lets the UI tell a turn that is
 * working from one that hangs: `lastStepAt` only moves when the turn really
 * did something. All fields except `checkedAt`/`reachable` are optional
 * because a turn served by Abo 2 reports no intermediate steps at all.
 */
export interface EmmyPulse {
  /** When the server last asked the Gateway (ISO). */
  checkedAt: string;
  /** False when the Gateway couldn't be asked at all — everything else is then unknown, not "idle". */
  reachable: boolean;
  /** Whether the Gateway lists a turn as running for this chat; undefined = couldn't tell. */
  running?: boolean;
  /** Time of the turn's newest transcript entry (ISO); undefined = nothing visible yet. */
  lastStepAt?: string;
  /** What that entry was, in plain German ("Befehl: Overlay bauen"). */
  step?: string;
  /** True while that entry is a tool call still waiting for its result. */
  stepRunning?: boolean;
  /** Tool calls seen in this turn so far. */
  steps?: number;
}

export interface EmmyActivity {
  chatId: string;
  /** What she's working on, in her own words; falls back to a generic note. */
  note: string;
  /** When this activity started (ISO) — the UI shows how long she's been at it. */
  since: string;
  /** When the note was last refreshed (ISO); a stale note is dropped by the server. */
  updatedAt: string;
  /** Latest self-reported source count, if Emmy included one in this progress ping. */
  sourcesSearched?: number;
  /** Latest self-reported 0-100 knowledge estimate, if Emmy included one in this progress ping. */
  knowledgeLevel?: number;
  /** Live sign of life from the Gateway; absent until the first poll after the turn started. */
  pulse?: EmmyPulse;
}

/** A deleted conversation, kept verbatim so nothing is lost when a chat is cleared. */
export interface EmmyArchiveEntry {
  id: string;
  chat: EmmyChat;
  messages: EmmyMessage[];
  archivedAt: string;
}

/** List view of the archive — the messages themselves are fetched per entry. */
export interface EmmyArchiveSummary {
  id: string;
  chatId: string;
  title: string;
  kind: EmmyChatKind;
  category?: EmmyCategory;
  archivedAt: string;
  messageCount: number;
}

// Server -> client over the single /ws/emmy socket. The chat list and the
// activity list are pushed whole on connect and whenever they change;
// individual new messages stream in and the client routes them to the right
// chat by chatId.
/**
 * A free-floating reference window on the home screen. Emmy fills it with a
 * compiled dossier on a topic; the user drags/resizes it like a browser
 * window and keeps chatting underneath. Persisted so it survives reloads;
 * `minimized` hides the window but keeps it listed in the sidebar.
 */
export interface EmmyTopicWindow {
  id: string;
  title: string;
  content: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minimized: boolean;
  createdAt: string;
  updatedAt: string;
}

export type EmmyTopicWindowPatch = Partial<
  Pick<EmmyTopicWindow, "title" | "content" | "x" | "y" | "w" | "h" | "minimized">
>;

export type EmmyServerMessage =
  | { type: "chats"; chats: EmmyChat[] }
  | { type: "message"; message: EmmyMessage }
  | { type: "activity"; activities: EmmyActivity[] }
  | { type: "topic-windows"; topicWindows: EmmyTopicWindow[] }
  /** A chat's live history was archived and blanked (the general chat after
      /neu or a research/check spin-off) — clients drop their local copy. */
  | { type: "chat-cleared"; chatId: string }
  /**
   * Live /v1/chat/completions streaming (general chat only, see
   * openclaw-chat-completions.ts/general-chat-turn.ts). A turn's text arrives
   * as zero or more `stream-chunk` deltas between one `stream-reset` (also
   * sent again on an Abo switch or a gateway-restart retry, since each of
   * those starts a fresh upstream request) and one `stream-end` — the client
   * accumulates chunks client-side into a provisional bubble and drops it
   * once `stream-end` arrives (the real, persisted reply comes separately as
   * a normal `message` event, already cleaned of ATTACH:/OPTIONS: markers).
   */
  | { type: "stream-reset"; chatId: string }
  | { type: "stream-chunk"; chatId: string; delta: string }
  | { type: "stream-end"; chatId: string }
  /**
   * Only ever sent to the kiosk's own /ws/emmy connection (see
   * ws.server.ts's isKiosk check) — tells it to show the given same-origin
   * path full-screen (the KI-Nachhilfe Spickzettel-Anzeige while Aaron
   * learns on the iPad) or, when `path` is null, return to the normal view.
   */
  | { type: "kiosk-focus"; path: string | null }
  /**
   * Only ever sent to the kiosk's own /ws/emmy connection, like `kiosk-focus`
   * above — but non-covering: tells the kiosk to show the given same-origin
   * path as a right-half side panel (the KI-Nachhilfe Spickzettel-Anzeige)
   * next to whatever's already on screen, instead of taking over the whole
   * display. `path` null closes the panel again. Auftrag 6 (06.12.2026):
   * Aaron wants the Spickzettel next to the running Lernprogramm window, not
   * instead of it.
   */
  | { type: "kiosk-zettel"; path: string | null };
