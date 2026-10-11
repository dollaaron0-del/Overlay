import fs from "node:fs";
import { config } from "../config.js";
import { resolveProjectDir } from "../projects/projects.registry.js";
import type { Project } from "../projects/projects.types.js";
import { ensureProjectClaudeHome, hasExistingConversation, sharedClaudeHomeDir, sharedCredentialsFile } from "./claude-home.js";
import { ensureGitCredentialHelper } from "./git-credentials.js";
import { buildSandboxCommand } from "./sandbox.js";
import { PtySession, sanitizeTmuxSessionName } from "./pty.session.js";

const sessions = new Map<string, PtySession>();

/**
 * Whether any project terminal currently has a browser client attached.
 * Exposed (together with the host terminal, see host-terminal.manager.ts) so
 * the root-run auto-update check (deploy/check-and-update.sh) defers
 * restarting this process only while someone is actually connected to a
 * terminal — not merely because a pty exists. A pty deliberately outlives a
 * disconnect (see pty.ws.ts) so reopening a project resumes it; keying the
 * deploy deferral on that would have blocked every update for the ~hour-long
 * MAX_DEFERS window even with nobody watching.
 */
export function hasConnectedClients(): boolean {
  for (const session of sessions.values()) {
    if (session.isAlive && session.hasAttachedClients) return true;
  }
  return false;
}

/**
 * Kills a project's pty and drops it from the map so the next connection
 * spawns a fresh one. Backs the terminal's "Neu starten" button for a
 * session whose process (typically the claude CLI) has wedged — reconnecting
 * alone would just re-attach to the same stuck pty.
 */
export function evictSession(projectId: string): void {
  const session = sessions.get(projectId);
  if (!session) return;
  sessions.delete(projectId);
  session.kill();
}

export function getOrCreateSession(project: Project): PtySession {
  const existing = sessions.get(project.id);
  if (existing && existing.isAlive) return existing;

  // Resolve symlinks: Claude Code files conversations by working directory,
  // and a project reached through a link (/opt/apps/Aktien ->
  // /home/aaron/Aktien1) would otherwise land under a different key
  // depending on the path, splitting one project's history in two.
  //
  // A project that pins its real code elsewhere via codeDir (its APPS_ROOT
  // dir is only an empty placeholder — see Project.codeDir) runs its terminal
  // *in* that code: the shell starts there, the directory is bound into the
  // sandbox, and the conversation/--continue key lines up with where edits
  // actually happen instead of the empty stub.
  const cwd = realPathOrSelf(project.codeDir ?? resolveProjectDir(project));
  const claudeHome = ensureProjectClaudeHome(project.id, cwd);
  ensureGitCredentialHelper(cwd);

  // --continue resumes the most recent conversation for this cwd. Below,
  // the pty itself now survives a server restart (tmuxSessionName — see
  // pty.session.ts), so a fresh PtySession *object* here no longer implies a
  // fresh underlying process: tmux's `-A` re-attaches to whatever is still
  // running under this project's session name and ignores the command/args
  // built below entirely in that case. This flag still matters for the
  // genuinely new cases — a project terminal that was never opened, or a
  // tmux session that was deliberately killed ("Neu starten") or that
  // outlived even tmux (e.g. the server's disk was wiped) — so reopening a
  // project lands back in the existing chat instead of a blank one rather
  // than a brand-new one. Only added when a transcript for this cwd
  // actually exists: Claude Code does NOT fall back to a fresh session when
  // there is nothing to resume — it prints "No conversation found to
  // continue" and exits immediately, which would kill a brand-new project's
  // very first terminal before the user can type anything. Only added for
  // the real CLI — CLAUDE_COMMAND is overridden to e.g. "bash" for local
  // pty-plumbing tests, which doesn't understand this flag.
  const claudeArgs =
    config.CLAUDE_COMMAND === "claude" && hasExistingConversation(claudeHome, cwd) ? ["--continue"] : [];

  // Sandboxed by default, so a session cannot reach the neighbouring projects
  // or this installation's secrets. buildSandboxCommand throws with an
  // actionable message when bubblewrap is missing rather than quietly
  // dropping the boundary — that failure is visible in the terminal, whereas
  // a silent fallback would not be.
  const { command, args } = config.TERMINAL_SANDBOX
    ? buildSandboxCommand(config.CLAUDE_COMMAND, claudeArgs, {
        projectDir: cwd,
        claudeHome,
        appsRoot: realPathOrSelf(config.APPS_ROOT),
        serverDir: process.cwd(),
        sharedClaudeHome: sharedClaudeHomeDir(),
        sharedCredentialsFile: sharedCredentialsFile(),
      })
    : { command: config.CLAUDE_COMMAND, args: claudeArgs };

  const session = new PtySession(
    command,
    args,
    cwd,
    {
      CLAUDE_CONFIG_DIR: claudeHome,
      ...(config.GIT_SANDBOX_PUSH_TOKEN ? { GH_TOKEN: config.GIT_SANDBOX_PUSH_TOKEN } : {}),
    },
    sanitizeTmuxSessionName(`project-${project.id}`),
  );
  sessions.set(project.id, session);
  session.onExit(() => {
    if (sessions.get(project.id) === session) sessions.delete(project.id);
  });
  return session;
}

/**
 * A project directory that has gone missing should surface as the spawn
 * failing on a real path, not as this helper throwing first with a less
 * obvious message.
 */
function realPathOrSelf(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}
