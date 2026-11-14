import fs from "node:fs";
import http from "node:http";
import { config } from "./config.js";
import { createApp } from "./server.js";
import { attachWebSocketServer } from "./ws/ws.server.js";
import { reconcileMemoryIndex } from "./emmy/emmy-memory.js";
import { sharedCredentialsFile } from "./pty/claude-home.js";
import { startGitDeployWatcher, stopGitDeployWatcher } from "./projects/git-deploy-watcher.js";
import { startCpuHealthScheduler } from "./cpu-health/cpu-health-scheduler.js";
import { startNetworkThroughputSampler } from "./network-throughput.js";
import { runInterruptedDispatchResumeTick } from "./emmy/emmy-scheduler.js";
import { startPulsePoller } from "./emmy/emmy-pulse.js";
import { publishEmmyChats } from "./emmy/emmy-bus.js";
import { listChats } from "./emmy/emmy-store.js";
import { restorePendingResumeCheckOnStartup } from "./emmy/claude-limit-state.js";

// Defense in depth: Express 4 does not catch a rejected promise thrown by an
// async route handler on its own — without this, one unexpected rejection
// (a flaky PM2 call, a transient fs error, anything not wrapped in its own
// try/catch) would otherwise crash this entire process for every project
// and every open terminal, not just fail the one request that triggered it.
// Route handlers should still catch their own expected failure modes and
// return a proper error response; this is only the last-resort net.
process.on("unhandledRejection", (reason) => {
  console.error("[unhandledRejection]", reason);
});
process.on("uncaughtException", (err) => {
  console.error("[uncaughtException]", err);
});

// Best-effort, not awaited: backfills Emmy's memory index for any message
// (live or archived) that predates this feature or was sent while Ollama was
// unreachable. Never blocks server startup and can never take the process down.
void reconcileMemoryIndex();

// Polls each project's .git/HEAD for new commits and auto-runs its deploy
// script when one appears — see git-deploy-watcher.ts. Opt-in per project
// via autoDeployOnCommit (PATCH /:id), off by default.
startGitDeployWatcher();

startCpuHealthScheduler();
startNetworkThroughputSampler();
// Live "is the turn working or hanging" signal for busy chats — see emmy-pulse.ts.
startPulsePoller();

const app = createApp();
const server = http.createServer(app);
const wss = attachWebSocketServer(server);

server.listen(config.PORT, config.BIND_ADDRESS, () => {
  console.log(`Overlay server listening on http://${config.BIND_ADDRESS}:${config.PORT} (${config.NODE_ENV})`);
  // Loud on every start, because the one way this flag turns dangerous is
  // being forgotten: it is only safe while an auth proxy really is in front.
  if (config.AUTH_DISABLED) {
    console.warn(
      "[auth] AUTH_DISABLED=1 — the Remote-User header check is OFF. Every route is unauthenticated unless a proxy (Authelia) enforces auth in front of this process.",
    );
  }
  // Loud on every start, because this is otherwise a silent failure: without
  // it, ensureProjectClaudeHome() just skips the credentials symlink (see
  // pty/claude-home.ts's linkCredentials) and every project terminal quietly
  // falls back to prompting for /login instead of sharing the one account.
  if (!fs.existsSync(sharedCredentialsFile())) {
    console.warn(
      `[claude-home] No Claude Code credentials found at ${sharedCredentialsFile()} — every project terminal will prompt for /login instead of sharing one account. ` +
        (config.CLAUDE_SHARED_HOME
          ? "CLAUDE_SHARED_HOME is set, but nothing is logged in at that path yet — run `claude login` as the user who owns it."
          : "CLAUDE_SHARED_HOME is unset, so this fell back to this process's own home dir — set it to the .claude directory of whichever user ran `claude login` (see docs/DEPLOYMENT.md)."),
    );
  }
  // Best-effort, not awaited: recovers any chat whose dispatch was still
  // marked in-flight when this process last died (pm2 restart mid-turn —
  // see dispatchInFlightSince's doc comment in emmy-types.ts). The periodic
  // systemd-timer tick (emmy-scheduler.routes.ts) covers this too, but only
  // every ~15min; running it once right here means a chat interrupted by
  // the very restart that just happened doesn't sit dead that whole window.
  void runInterruptedDispatchResumeTick()
    .then((result) => {
      if (result.resumed.length > 0) {
        console.log(`[emmy-scheduler] resumed ${result.resumed.length} dispatch(es) interrupted by the last restart.`);
        return listChats().then(publishEmmyChats);
      }
    })
    .catch((err) => console.error(`[emmy-scheduler] startup dispatch-resume failed: ${(err as Error).message}`));
  // Re-arms the precise Claude-limit resume check (an in-memory setTimeout,
  // lost on every restart) if the persisted state is still limited — see
  // restorePendingResumeCheckOnStartup's own doc comment.
  void restorePendingResumeCheckOnStartup().catch((err) =>
    console.error(`[claude-limit-state] startup resume-check restore failed: ${(err as Error).message}`),
  );
});

function shutdown(): void {
  // http.Server#close() only stops accepting new connections and waits for
  // existing ones to end on their own — a long-lived WS client (terminal,
  // status poll, log stream) would otherwise keep this callback from ever
  // firing, so a restart/deploy hangs until PM2's SIGKILL timeout instead of
  // exiting cleanly. Terminating every live WS connection up front makes
  // server.close()'s callback actually fire.
  stopGitDeployWatcher();
  for (const client of wss.clients) client.terminate();
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
