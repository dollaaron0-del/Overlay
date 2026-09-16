import { runCommand } from "../security/run-tool.js";

// Kept in sync with the same pattern in projects.registry.ts's
// assertValidPm2RootName — checked again here since this is the function
// that actually shells out, and must never trust a name it wasn't the one to
// validate (e.g. a value read straight from projects.json).
const NAME_PATTERN = /^[a-zA-Z0-9_.-]+$/;

function assertValidName(name: string): void {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Refusing to operate on an invalid pm2-root process name: ${name}`);
  }
}

export type Pm2RootStatus = "online" | "stopped" | "errored" | "unknown";

const STATUS_TIMEOUT_MS = 10_000;
const ACTION_TIMEOUT_MS = 20_000;

// This server's pm2 is only installed as a global npm package — there is no
// /usr/bin/pm2, just /usr/local/lib/node_modules/pm2/bin/pm2 (and a
// /usr/local/bin/pm2 symlink to it, which sudoers rules must NOT reference:
// sudo matches the argv path literally, so a rule written against the
// symlink silently refuses a call made against the real path and vice versa
// — see docs/DEPLOYMENT.md).
const PM2_BIN = "/usr/local/lib/node_modules/pm2/bin/pm2";

// The status poll (server/src/ws/status.ws.ts) runs every 3s per connected
// client with no client-side cap on tab count. Without this cooldown, a
// pm2-root project with a missing/broken sudoers rule gets hammered with a
// doomed `sudo` call on every single tick from every open tab — which, on a
// box where sudo mails root on each unauthorized attempt, filled root's
// local mailbox past 1GB in under an hour (2026-09-14). Once a check fails,
// skip real attempts for a while and just replay the cached result.
const FAILURE_COOLDOWN_MS = 60_000;
const lastFailureAt = new Map<string, number>();
const lastKnownStatus = new Map<string, Pm2RootStatus>();

// The failure cooldown above only covers *broken* setups. A working one was
// just as wasteful: every status tick (3s, per connected tab) shelled out its
// own `sudo pm2 jlist`, and pm2's CLI is a full node process — ~40 spawns/min
// with two kiosk tabs open, which is a large part of this box's idle load
// (2026-09-16). `jlist` returns every process at once, so one call can serve
// every name and every client: cache the parsed list briefly and let
// concurrent callers share a single in-flight call. Mutating actions drop the
// cache so the UI still reflects a restart immediately.
const SUCCESS_TTL_MS = 5_000;
let cachedList: { at: number; list: Pm2JlistEntry[] } | null = null;
let inFlight: Promise<JlistResult> | null = null;

interface Pm2JlistEntry {
  name?: string;
  pm2_env?: { status?: string };
}

type JlistResult =
  | { ok: true; list: Pm2JlistEntry[] }
  // `cooldown` separates "the privileged call itself failed" (worth backing
  // off from, the 1GB-mailbox case) from "it ran but printed nonsense", which
  // retrying cannot make worse.
  | { ok: false; cooldown: boolean };

function invalidateJlistCache(): void {
  cachedList = null;
}

async function fetchJlist(): Promise<JlistResult> {
  if (cachedList && Date.now() - cachedList.at < SUCCESS_TTL_MS) {
    return { ok: true, list: cachedList.list };
  }
  if (inFlight) return inFlight;

  const pending = (async (): Promise<JlistResult> => {
    const result = await runCommand("sudo", [PM2_BIN, "jlist"], { timeoutMs: STATUS_TIMEOUT_MS }).catch(() => null);
    if (!result || result.exitCode !== 0) return { ok: false, cooldown: true };

    let list: unknown;
    try {
      list = JSON.parse(result.stdout);
    } catch {
      return { ok: false, cooldown: false };
    }
    if (!Array.isArray(list)) return { ok: false, cooldown: false };

    cachedList = { at: Date.now(), list: list as Pm2JlistEntry[] };
    return { ok: true, list: cachedList.list };
  })();

  inFlight = pending;
  try {
    return await pending;
  } finally {
    if (inFlight === pending) inFlight = null;
  }
}

/**
 * `pm2 jlist` only works against the daemon owned by whoever runs it — since
 * this process is owned by *root's* PM2 daemon, reading its status needs
 * sudo just like the mutating actions below (unlike systemd, where
 * `systemctl is-active` needs no privilege). Requires the same sudoers rule
 * as pm2RootAction, see docs/DEPLOYMENT.md.
 */
export async function pm2RootStatus(name: string): Promise<Pm2RootStatus> {
  assertValidName(name);

  const failedAt = lastFailureAt.get(name);
  if (failedAt !== undefined && Date.now() - failedAt < FAILURE_COOLDOWN_MS) {
    return lastKnownStatus.get(name) ?? "unknown";
  }

  const jlist = await fetchJlist();
  if (!jlist.ok) {
    if (jlist.cooldown) {
      lastFailureAt.set(name, Date.now());
      lastKnownStatus.set(name, "unknown");
    }
    return "unknown";
  }
  lastFailureAt.delete(name);

  const entry = jlist.list.find((p) => p?.name === name);
  const status = entry ? mapState(entry.pm2_env?.status) : "stopped";
  lastKnownStatus.set(name, status);
  return status;
}

function mapState(status: string | undefined): Pm2RootStatus {
  if (status === "online") return "online";
  if (status === "stopped" || status === "stopping") return "stopped";
  if (status === "errored") return "errored";
  return "unknown";
}

/**
 * Mutating actions need root. Overlay never grants that itself — the real
 * server needs a narrow, per-process-name sudoers rule added by hand (same
 * pattern as the systemd-kind projects in server/src/systemd/systemd.service.ts,
 * see docs/DEPLOYMENT.md's "PM2-Prozesse unter fremdem User" section).
 * Without a matching rule this just fails with a clear permission error,
 * surfaced to the Overlay UI like any other failed action — it does not
 * silently no-op.
 */
export async function pm2RootAction(name: string, action: "start" | "stop" | "restart"): Promise<void> {
  assertValidName(name);
  const result = await runCommand("sudo", [PM2_BIN, action, name], { timeoutMs: ACTION_TIMEOUT_MS });
  invalidateJlistCache();
  if (result.exitCode !== 0) {
    throw new Error(
      `sudo pm2 ${action} ${name} fehlgeschlagen (exit ${result.exitCode}): ${result.stderr.slice(0, 500) || 'siehe docs/DEPLOYMENT.md, Abschnitt "PM2-Prozesse unter fremdem User" (sudoers-Einrichtung)'}`,
    );
  }
}
