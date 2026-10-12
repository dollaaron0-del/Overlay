import * as pty from "node-pty";
import type { IPty } from "node-pty";
import { execFile, execFileSync } from "node:child_process";

const SCROLLBACK_MAX_CHARS = 1_000_000; // ~1MB of terminal output
/** `ESC ] 52 ; <params> ; <payload>` terminated by BEL or ST. */
const OSC_52 = /\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const INITIAL_COLS = 80;
const INITIAL_ROWS = 24;

/**
 * Turns a project id / host-terminal id into a valid, collision-safe tmux
 * session name. tmux session names can't contain `:` (it separates
 * session:window.pane in target syntax) and a bare `.` is asking for
 * trouble in the same way, so anything outside a safe set gets replaced.
 * The `overlay-` prefix namespaces these away from any session someone
 * might start by hand on the same machine.
 */
export function sanitizeTmuxSessionName(rawId: string): string {
  const safe = rawId.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `overlay-${safe}`;
}

/**
 * Settings every PtySession-owned tmux session needs, applied with `-g` so
 * setting them once covers every session this server ever creates (tmux
 * options at that scope live on the *server*, not the session — the first
 * session to exist already brought the server up).
 *
 *  - set-clipboard on: without it, the claude CLI's OSC 52 "copied the login
 *    link to your clipboard" never reaches the browser — tmux swallows OSC
 *    52 by default and only forwards it with this on (confirmed in an
 *    isolated repro, 2026-10-11: off -> byte never reaches the attached
 *    client; on -> it does).
 *  - prefix None: tmux's own prefix key (Ctrl+B by default) would otherwise
 *    intercept that exact keystroke before it ever reaches the shell/CLI
 *    inside — breaking bash's own Ctrl+B (cursor back one character) the
 *    moment a session is tmux-backed. Confirmed in the same repro: with the
 *    default prefix, a Ctrl+B typed into the pane vanishes into tmux and
 *    never reaches bash; with prefix None, bash's own readline handles it
 *    correctly. Nothing here ever needs tmux's own command mode — every
 *    interaction with tmux itself happens out-of-band via the `tmux`
 *    CLI (new-session/kill-session/capture-pane), never through the
 *    attached pane — so losing the prefix costs nothing.
 *  - history-limit: tmux's own default (2000) is generously short next to
 *    hours of Claude CLI output; a generous limit here is what makes
 *    capture-pane below worth doing at all.
 * Deliberately does NOT set `mouse on`. That was the first instinct for
 * making the wheel scroll tmux's own history (see scroll() below for why
 * xterm.js's own scrollback has nothing to scroll into otherwise) and it
 * does work for the wheel — but tmux's mouse mode also makes xterm.js
 * forward click-drag as mouse reports instead of letting its own
 * SelectionService run, which silently breaks copying text out of the
 * terminal entirely (confirmed end-to-end, 2026-10-11: drag-select then
 * Ctrl+C copied nothing, with or without the usual Shift override). scroll()
 * gets the same result a different way, so mouse mode never needs to go on.
 *
 * Retries briefly: this runs right after spawning a *brand new* session, so
 * the tmux server can still be mid-startup for the first call or two.
 */
function applyTmuxServerDefaults(attempt = 0): void {
  const MAX_ATTEMPTS = 5;
  try {
    execFileSync("tmux", ["set-option", "-g", "set-clipboard", "on"]);
    execFileSync("tmux", ["set-option", "-g", "prefix", "None"]);
    execFileSync("tmux", ["set-option", "-g", "history-limit", "50000"]);
  } catch {
    if (attempt < MAX_ATTEMPTS) {
      setTimeout(() => applyTmuxServerDefaults(attempt + 1), 150);
    }
    // Past MAX_ATTEMPTS: leave tmux on its defaults rather than retrying
    // forever — the session itself still works, just without OSC 52 /
    // without the prefix freed up, which is survivable.
  }
}

/**
 * Best-effort history replay for a client attaching to a tmux session that
 * already existed before this PtySession object did — i.e. the session
 * survived an Overlay restart, but this in-memory `scrollback` string is a
 * brand new empty one. Without this, a reattached client would only see
 * whatever tmux's own attach redraw repaints (one screenful, live, with
 * correct colors — that part needs no help, see the onData handler below)
 * and nothing from further back, even though tmux itself still has it.
 *
 * `-p` (plain text, no SGR colour codes) loses formatting for exactly this
 * replayed slice; the live redraw right after it is in full color as
 * always, so only scrolled-past history looks plain — a reasonable trade
 * for not losing it outright. Silently returns "" on any failure (e.g.
 * called a few ms too early on a session that's still being created, where
 * there's nothing worth capturing yet anyway).
 */
function captureTmuxHistory(sessionName: string): string {
  try {
    return execFileSync("tmux", ["capture-pane", "-t", sessionName, "-p", "-S", "-"], {
      encoding: "utf8",
      timeout: 2000,
    });
  } catch {
    return "";
  }
}

function killTmuxSession(sessionName: string): void {
  execFile("tmux", ["kill-session", "-t", sessionName], () => {
    // Best effort — if the session is already gone there's nothing to do,
    // and there's no one left to report a different failure to.
  });
}

export class PtySession {
  readonly proc: IPty;
  private scrollback = "";
  private readonly subscribers = new Set<(chunk: string) => void>();
  private readonly exitSubscribers = new Set<(code: number, signal?: number) => void>();
  private exited = false;
  /** Viewport last reported by each attached client, keyed by connection. */
  private readonly clientSizes = new Map<string, { cols: number; rows: number }>();
  /**
   * Connection ids of the browser clients currently attached. Distinct from
   * clientSizes because a client counts as attached the moment its socket
   * opens, before it has sent its first `resize`. Read by the auto-update
   * check (via the managers) so a deploy is deferred only while someone is
   * actually looking at a terminal — a pty with no client outlives the
   * disconnect by design (see pty.ws.ts) but must not hold back an update.
   */
  private readonly attachedClients = new Set<string>();
  private cols = INITIAL_COLS;
  private rows = INITIAL_ROWS;
  private readonly tmuxSessionName?: string;
  /**
   * Set while scroll() has put a tmux-backed session into copy-mode to
   * serve a wheel-scroll gesture (see scroll()'s doc comment). tmux's
   * copy-mode is modal: once in it, keys navigate/search the scrollback
   * instead of reaching the shell, so the next real keystroke has to back
   * out of it first — write() does exactly that, then clears this flag.
   * Tracked in memory rather than asked of tmux (`#{pane_in_mode}`) because
   * this needs checking on every single keystroke, and a synchronous CLI
   * round-trip per character is not worth paying for something this session
   * already knows the answer to.
   */
  private inCopyMode = false;

  /**
   * `tmuxSessionName`, when given, runs the command inside `tmux new-session
   * -A -s <name>` instead of spawning it directly. `-A` ("attach-or-create")
   * is the whole point: if a session by that name is still running — the
   * ordinary case after an Overlay restart, since tmux's server is a
   * separate process tree pm2 never touches — this attaches to the *already
   * running* command (Claude CLI mid-task and all) instead of starting a
   * new one. Without a name, behaviour is unchanged from before (used by
   * tests, which have no interest in a real tmux round-trip).
   *
   * Only wraps the *outer* spawn; a sandboxed command (see sandbox.ts) is
   * still passed in command+args exactly as built by the caller and simply
   * becomes tmux's pane command. `buildSandboxCommand`'s `--die-with-parent`
   * then ties the sandbox to tmux's pane process rather than to this Node
   * process, which is the point — it still cannot outlive its session, just
   * a longer-lived one than before.
   */
  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string> = {},
    tmuxSessionName?: string,
  ) {
    this.tmuxSessionName = tmuxSessionName;
    const [spawnCommand, spawnArgs] = tmuxSessionName
      ? ["tmux", ["new-session", "-A", "-s", tmuxSessionName, "--", command, ...args]]
      : [command, args];

    this.proc = pty.spawn(spawnCommand, spawnArgs, {
      name: "xterm-256color",
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
      cwd,
      env: { ...(process.env as Record<string, string>), ...env },
    });

    if (tmuxSessionName) {
      applyTmuxServerDefaults();
      this.scrollback = captureTmuxHistory(tmuxSessionName);
    }

    this.proc.onData((chunk) => {
      this.scrollback += chunk;
      if (this.scrollback.length > SCROLLBACK_MAX_CHARS) {
        this.scrollback = this.scrollback.slice(-SCROLLBACK_MAX_CHARS);
      }
      for (const sub of this.subscribers) sub(chunk);
    });

    this.proc.onExit(({ exitCode, signal }) => {
      this.exited = true;
      for (const sub of this.exitSubscribers) sub(exitCode, signal);
    });
  }

  get isAlive(): boolean {
    return !this.exited;
  }

  /** Registers a newly attached browser client. */
  addClient(clientId: string): void {
    this.attachedClients.add(clientId);
  }

  /** Whether at least one browser client is attached right now. */
  get hasAttachedClients(): boolean {
    return this.attachedClients.size > 0;
  }

  /**
   * A real keystroke (as opposed to the out-of-band scroll() below) always
   * means the user wants to be talking to the live shell/CLI again. If a
   * wheel-scroll gesture left this session in tmux's copy-mode, back out of
   * it first — otherwise this very keystroke would navigate copy-mode
   * instead of reaching the shell, and everything typed after would too,
   * until something else happened to cancel it.
   */
  write(data: string): void {
    if (this.exited) return;
    if (this.inCopyMode && this.tmuxSessionName) {
      this.inCopyMode = false;
      const name = this.tmuxSessionName;
      execFile("tmux", ["send-keys", "-t", name, "-X", "cancel"], () => this.proc.write(data));
      return;
    }
    this.proc.write(data);
  }

  /**
   * Routes a mouse-wheel gesture to tmux's copy-mode instead of to xterm.js's
   * own scrollback. tmux manages its pane as its own full-screen grid,
   * redrawn via cursor-positioned escapes rather than a plain stream of
   * newlines, so the client's local scrollback has nothing useful left to
   * scroll into once a session is tmux-backed — wheel-scrolling visibly did
   * nothing at all (Aaron, 2026-10-11 night, right after tmux-backing every
   * session shipped: "Ich kann jetzt gar nicht mehr scrollen im Terminal").
   *
   * The obvious fix is tmux's own `mouse on`, which makes it negotiate mouse
   * tracking with the attached client so wheel ticks arrive as mouse
   * reports instead — and does work for scrolling. It was tried and reverted
   * the same night: once mouse tracking is active, xterm.js forwards
   * click-drag as mouse reports too, instead of running its own
   * SelectionService, which breaks copying text out of the terminal
   * outright (confirmed with and without the usual Shift override to force
   * local selection — neither copied anything). This does the same job
   * out-of-band over the `tmux` CLI instead, so mouse tracking never needs
   * to go on and click-drag selection is untouched.
   *
   * No-op for a session without a tmux backing (the plain-spawn path used by
   * tests) — there is no copy-mode to enter.
   */
  scroll(lines: number): void {
    if (!this.tmuxSessionName || lines === 0 || this.exited) return;
    const name = this.tmuxSessionName;
    const direction = lines > 0 ? "scroll-up" : "scroll-down";
    this.inCopyMode = true;
    // copy-mode is safe to invoke even if already in it (no-op on the
    // existing mode rather than an error), so no need to track that
    // separately before deciding whether to call it.
    execFile("tmux", ["copy-mode", "-t", name], () => {
      execFile("tmux", ["send-keys", "-t", name, "-X", "-N", String(Math.abs(lines)), direction], () => {});
    });
  }

  /**
   * Writes text as a single bracketed-paste block, the same shape a real
   * terminal sends when a user pastes multi-line text. Plain `write` sends
   * raw keystrokes: a bare "\n" inside the text is read by the CLI's input
   * prompt as its own Enter press, so a multi-paragraph message fragments
   * into several separately-submitted lines instead of arriving as one
   * prompt. Wrapping it in CSI 200~/201~ tells the CLI's readline "this is
   * pasted content," so internal newlines stay literal, regardless of
   * whether the app actually asked the terminal to enable bracketed-paste
   * mode (DECSET 2004) — xterm.js's own paste() only wraps when that mode is
   * active, which an Ink-based TUI like the Claude CLI may never toggle even
   * though it still parses the CSI markers on the way in, so relying on that
   * would silently fall back to unwrapped keystrokes.
   *
   * `submit`: whether to append a trailing \r so the CLI submits immediately
   * after the paste. The HTTP hand-off routes (Emmy → project terminal,
   * scaffold's initial prompt) want that — the text IS the instruction.
   * Interactive human paste (the terminal panel's Ctrl+V/right-click/paste
   * box) must not auto-press Enter on someone's behalf; they submit it
   * themselves once they've had a chance to look at what landed.
   */
  paste(text: string, submit: boolean = true): void {
    this.write(`\x1b[200~${text}\x1b[201~${submit ? "\r" : ""}`);
  }

  /**
   * Records one client's viewport and sizes the pty to the most recently
   * active one.
   *
   * A pty has exactly one size, but several clients can attach to the same
   * project session (iPad and desktop). Two approaches were tried before this
   * one, and both are worth remembering:
   *
   * Applying each incoming size directly, with no bookkeeping, meant a
   * disconnecting client left its size behind forever — open a project once
   * on the iPad and the desktop terminal stayed shrunk indefinitely.
   *
   * Taking the smallest of all attached clients (what tmux does) fixed that
   * but was wrong for how this app is actually used: the devices here are
   * rarely watched at the same time, one just sits in a background tab. A
   * portrait iPad left open then capped the desktop's columns at its own
   * while the rows still came from the desktop, so the output filled the full
   * height but only part of the width.
   *
   * Most-recently-active wins instead. Clients re-report their size whenever
   * they become visible (see useTerminalSocket), so the device actually being
   * looked at is the one that decides, and a background tab stops mattering
   * until it is brought forward again.
   */
  setClientSize(clientId: string, cols: number, rows: number): void {
    if (cols <= 0 || rows <= 0) return;
    // Re-inserting moves this client to the end: Map iterates in insertion
    // order, so "last entry" is the same as "most recently reported".
    this.clientSizes.delete(clientId);
    this.clientSizes.set(clientId, { cols, rows });
    this.applyActiveClientSize();
  }

  /** Drops a disconnected client and falls back to whoever reported last. */
  removeClient(clientId: string): void {
    this.attachedClients.delete(clientId);
    if (this.clientSizes.delete(clientId)) this.applyActiveClientSize();
  }

  private applyActiveClientSize(): void {
    // With no client attached there is nothing to resize to, so the last
    // agreed size is kept until someone attaches again.
    if (this.exited || this.clientSizes.size === 0) return;

    let active: { cols: number; rows: number } | undefined;
    for (const size of this.clientSizes.values()) active = size;
    if (!active || (active.cols === this.cols && active.rows === this.rows)) return;

    this.cols = active.cols;
    this.rows = active.rows;
    this.proc.resize(active.cols, active.rows);
  }

  /** Current pty grid, i.e. the most recently active client. Exposed for tests. */
  get size(): { cols: number; rows: number } {
    return { cols: this.cols, rows: this.rows };
  }

  /**
   * Returns the current scrollback so a newly attached client can repaint the terminal.
   *
   * OSC 52 is stripped out first. It writes to the client's system clipboard
   * and is a one-shot command rather than display state, so replaying it on
   * every reattach silently overwrote whatever the user had copied since --
   * the claude CLI puts its login link on the clipboard that way, and
   * reattaching after copying the auth code off the website pasted the stale
   * link instead. Live subscribers still get OSC 52 untouched (see onData
   * above), so copying from the terminal as it happens keeps working.
   */
  getScrollback(): string {
    return this.scrollback.replace(OSC_52, "");
  }

  onData(listener: (chunk: string) => void): () => void {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  onExit(listener: (code: number, signal?: number) => void): () => void {
    this.exitSubscribers.add(listener);
    return () => this.exitSubscribers.delete(listener);
  }

  /**
   * Tears the session down for real. For a tmux-backed session this also
   * kills the tmux session itself, not just this process's attached client —
   * otherwise "Neu starten" on a wedged Claude CLI would only detach from it,
   * and the very next connection would re-attach to the exact same stuck
   * session instead of a fresh one.
   */
  kill(): void {
    if (this.exited) return;
    if (this.tmuxSessionName) killTmuxSession(this.tmuxSessionName);
    this.proc.kill();
  }
}
