import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../config.js";
import { PtySession, sanitizeTmuxSessionName } from "./pty.session.js";

// Host-onto-itself ptys — deliberately outside any project's bubblewrap
// sandbox (see sandbox.ts), so they can run commands that don't belong to one
// project (systemctl, journalctl, disk usage, ...) next to a project's own
// terminal. Keyed by a client-chosen terminal id so more than one can be open
// at once (Aaron opening several host terminals side by side); each one
// surviving reconnects (same reasoning as project sessions, see
// pty.manager.ts) is still the point — there just isn't only ever one anymore.
// Each is also tmux-backed (pty.session.ts's tmuxSessionName), so a running
// command in here — this is the terminal the Claude CLI itself runs in —
// survives an Overlay restart too, not just a dropped websocket.
const sessions = new Map<string, PtySession>();

/**
 * Shells that exist purely to *refuse* a login. Spawning one is not an
 * error the pty layer can see: nologin prints "This account is currently
 * not available." and exits 1, so the terminal appears to open and then
 * dies instantly.
 */
const REFUSING_SHELLS = new Set(["nologin", "false"]);

const FALLBACK_SHELLS = ["/bin/bash", "/bin/sh"];

function isUsableShell(shell: string): boolean {
  if (REFUSING_SHELLS.has(path.basename(shell))) return false;
  try {
    fs.accessSync(shell, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the shell the host terminal runs.
 *
 * The subtlety is $SHELL: this process runs as a hardened *service* user
 * whose passwd entry deliberately says /usr/sbin/nologin (see
 * docs/SECURITY.md — the account must not be loginnable over ssh), and
 * systemd/pm2 export that same value as $SHELL. Taking it at face value
 * made every host-terminal connection open, print "This account is
 * currently not available." and exit 1 — the shell was refusing a login
 * that was never happening, since the pty is spawned by an
 * already-authenticated process rather than by logging in.
 *
 * So $SHELL is only a *hint* here, used when it points at something
 * actually runnable. An explicit HOST_TERMINAL_SHELL is always honoured as
 * given: if it is wrong the operator set it, and a spawn error naming their
 * value is more useful than silently running something else.
 */
export function resolveHostShell(): string {
  if (config.HOST_TERMINAL_SHELL) return config.HOST_TERMINAL_SHELL;

  const candidates = [process.env.SHELL, ...FALLBACK_SHELLS];
  for (const candidate of candidates) {
    if (candidate && isUsableShell(candidate)) return candidate;
  }
  // Nothing was runnable; let the spawn fail on the conventional shell so
  // the terminal shows a real ENOENT rather than this module guessing on.
  return FALLBACK_SHELLS[0];
}

/**
 * Home is the natural place to start, but a service user's home can be
 * missing entirely (DynamicUser=, a wiped /home) — and node-pty throws on a
 * non-existent cwd, which would take down the whole upgrade instead of just
 * starting somewhere else.
 */
function resolveHostCwd(): string {
  const preferred = config.HOST_TERMINAL_CWD || os.homedir();
  try {
    if (fs.statSync(preferred).isDirectory()) return preferred;
  } catch {
    // fall through
  }
  return "/";
}

/** Whether any host terminal currently has a browser client attached. */
export function hostSessionHasClients(): boolean {
  for (const session of sessions.values()) {
    if (session.isAlive && session.hasAttachedClients) return true;
  }
  return false;
}

/**
 * Kills one host terminal's shell and drops it from the map so the next
 * connection with that id spawns a fresh one — the "Neu starten" escape
 * hatch for a wedged host terminal, mirroring evictSession() for project
 * terminals.
 */
export function evictHostSession(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  session.kill();
}

export function getOrCreateHostSession(id: string): PtySession {
  const existing = sessions.get(id);
  if (existing?.isAlive) return existing;

  const shell = resolveHostShell();

  // Also override the inherited $SHELL: anything the user starts in here
  // (git's editor, sudo, tmux, a script asking "what shell am I in?") would
  // otherwise re-derive the same nologin path this function just rejected.
  const session = new PtySession(shell, [], resolveHostCwd(), { SHELL: shell }, sanitizeTmuxSessionName(`host-${id}`));
  sessions.set(id, session);
  session.onExit(() => {
    if (sessions.get(id) === session) sessions.delete(id);
  });
  return session;
}
