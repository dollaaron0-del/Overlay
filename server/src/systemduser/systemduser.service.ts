import { runCommand } from "../security/run-tool.js";

// Kept in sync with the same pattern in projects.registry.ts's
// assertValidSystemdUserUnit — checked again here since this is the
// function that actually shells out, and must never trust a unit name it
// wasn't the one to validate (e.g. a value read straight from projects.json).
const UNIT_PATTERN = /^[a-zA-Z0-9_.-]+\.service$/;

function assertValidUnit(unit: string): void {
  if (!UNIT_PATTERN.test(unit)) {
    throw new Error(`Refusing to operate on an invalid systemd --user unit name: ${unit}`);
  }
}

export type SystemdUserStatus = "online" | "stopped" | "errored" | "unknown";

// `systemctl --user` only works for whoever owns that session — unlike the
// system-wide "systemd" kind (server/src/systemd/systemd.service.ts), even a
// read-only status check needs sudo to become that user first. There is
// exactly one owner today; see docs/DEPLOYMENT.md if that ever needs to vary
// per project.
const SYSTEMD_USER = "aaron";
const CTL_SCRIPT = "/home/aaron/.openclaw/workspace/scripts/systemd-user/ctl.sh";

const STATUS_TIMEOUT_MS = 10_000;
const ACTION_TIMEOUT_MS = 20_000;

// Same reasoning as pm2root.service.ts's FAILURE_COOLDOWN_MS: the status
// poll (server/src/ws/status.ws.ts) runs every 3s per connected client, and
// this status check is now a real `sudo` spawn too — a missing/broken
// sudoers rule would otherwise hammer `sudo` (and root's mailbox) exactly
// like the 2026-09-14 pm2-root incident. Back off after a failure instead of
// retrying every tick.
const FAILURE_COOLDOWN_MS = 60_000;
const lastFailureAt = new Map<string, number>();
const lastKnownStatus = new Map<string, SystemdUserStatus>();

export async function systemdUserStatus(unit: string): Promise<SystemdUserStatus> {
  assertValidUnit(unit);

  const failedAt = lastFailureAt.get(unit);
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_COOLDOWN_MS) {
    return lastKnownStatus.get(unit) ?? "unknown";
  }

  const result = await runCommand("sudo", ["-H", "-u", SYSTEMD_USER, CTL_SCRIPT, "status", unit], {
    timeoutMs: STATUS_TIMEOUT_MS,
  }).catch(() => null);

  if (!result || result.exitCode !== 0) {
    lastFailureAt.set(unit, Date.now());
    lastKnownStatus.set(unit, "unknown");
    return "unknown";
  }
  lastFailureAt.delete(unit);

  const status = mapState(result.stdout.trim());
  lastKnownStatus.set(unit, status);
  return status;
}

function mapState(state: string): SystemdUserStatus {
  if (state === "active") return "online";
  if (state === "inactive" || state === "deactivating") return "stopped";
  if (state === "failed") return "errored";
  return "unknown";
}

/**
 * Mutating actions need to become `aaron` (see SYSTEMD_USER above). Overlay
 * never grants that itself — the real server needs a narrow sudoers rule
 * added by hand for scripts/systemd-user/ctl.sh (same pattern as the
 * pm2-root kind, see docs/DEPLOYMENT.md). Without a matching rule this just
 * fails with a clear permission error, surfaced to the Overlay UI like any
 * other failed action — it does not silently no-op.
 */
export async function systemdUserAction(unit: string, action: "start" | "stop" | "restart"): Promise<void> {
  assertValidUnit(unit);
  const result = await runCommand("sudo", ["-H", "-u", SYSTEMD_USER, CTL_SCRIPT, action, unit], {
    timeoutMs: ACTION_TIMEOUT_MS,
  });
  lastFailureAt.delete(unit);
  if (result.exitCode !== 0) {
    throw new Error(
      `sudo -u ${SYSTEMD_USER} ctl.sh ${action} ${unit} fehlgeschlagen (exit ${result.exitCode}): ${result.stderr.slice(0, 500) || "siehe docs/DEPLOYMENT.md, Abschnitt \"systemd --user-Dienste unter fremdem User\" (sudoers-Einrichtung)"}`,
    );
  }
}
