import * as pty from "node-pty";
import type { IPty } from "node-pty";

const SCROLLBACK_MAX_CHARS = 1_000_000; // ~1MB of terminal output
/** `ESC ] 52 ; <params> ; <payload>` terminated by BEL or ST. */
const OSC_52 = /\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)/g;
const INITIAL_COLS = 80;
const INITIAL_ROWS = 24;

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

  constructor(command: string, args: string[], cwd: string, env: Record<string, string> = {}) {
    this.proc = pty.spawn(command, args, {
      name: "xterm-256color",
      cols: INITIAL_COLS,
      rows: INITIAL_ROWS,
      cwd,
      env: { ...(process.env as Record<string, string>), ...env },
    });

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

  write(data: string): void {
    if (!this.exited) this.proc.write(data);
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

  kill(): void {
    if (!this.exited) this.proc.kill();
  }
}
