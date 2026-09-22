import { spawn } from "node:child_process";
import readline from "node:readline";
import { runCommand } from "../security/run-tool.js";

const UNIT_PATTERN = /^[a-zA-Z0-9_.-]+\.service$/;
const BACKLOG_TIMEOUT_MS = 10_000;

const SYSTEMD_USER = "aaron";
const CTL_SCRIPT = "/home/aaron/.openclaw/workspace/scripts/systemd-user/ctl.sh";

function assertValidUnit(unit: string): void {
  if (!UNIT_PATTERN.test(unit)) {
    throw new Error(`Refusing to read logs for an invalid systemd --user unit name: ${unit}`);
  }
}

export interface LogLine {
  stream: "out" | "err";
  text: string;
}

/**
 * Unlike the system-wide systemd-kind logbus, `journalctl --user` needs to
 * run as the unit's owner (see systemduser.service.ts) — even the backlog is
 * a privileged read here, same reasoning as pm2root.logbus.ts.
 */
export async function getBacklog(unit: string, maxLines = 200): Promise<LogLine[]> {
  assertValidUnit(unit);
  const result = await runCommand(
    "sudo",
    ["-H", "-u", SYSTEMD_USER, CTL_SCRIPT, "logs", unit, String(maxLines)],
    { timeoutMs: BACKLOG_TIMEOUT_MS },
  ).catch(() => null);
  if (!result || result.exitCode !== 0) return [];
  return result.stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((text) => ({ stream: "out" as const, text }));
}

/** One `sudo -u aaron ctl.sh logs-follow`-equivalent child process per subscriber — same reasoning as pm2root.logbus.ts. */
export function subscribeToLogs(unit: string, onLine: (line: LogLine) => void): () => void {
  assertValidUnit(unit);
  const child = spawn("sudo", ["-H", "-u", SYSTEMD_USER, CTL_SCRIPT, "logs-follow", unit], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  // Without this, a spawn failure (sudo missing, EACCES, EMFILE) fires an
  // unhandled 'error' event and crashes the whole process — not just this
  // one subscriber.
  child.on("error", (err) =>
    console.error(`[systemduser.logbus] Failed to spawn sudo ctl.sh logs-follow for unit "${unit}":`, err),
  );
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (text) => onLine({ stream: "out", text }));

  return () => {
    rl.close();
    child.kill();
  };
}
