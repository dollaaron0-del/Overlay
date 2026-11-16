import { Router } from "express";
import { aboOfModel, getAboLimit, getLastAnsweredAbo } from "./emmy/abo-state.js";
import { getSystemStats } from "./system-stats.js";
import { runCommand } from "./security/run-tool.js";
import { appendAuditEntry } from "./audit/audit-log.js";
import {
  parseUpdateUnitStatus,
  describeUpdateFailure,
  UPDATE_UNIT_PROPERTIES,
  UPDATE_JOURNAL_LINES,
} from "./update-status.js";
import { captureCpuHealthSnapshot } from "./cpu-health/cpu-health.js";
import { readCpuHealthHistory } from "./cpu-health/cpu-health-store.js";
import { getNetworkThroughput } from "./network-throughput.js";
import { getModelStatus } from "./system-models.js";
import { getModelOverride, setModelOverride, PICKABLE_MODELS } from "./system/model-override.js";
import { evictHostSession } from "./pty/host-terminal.manager.js";
import { getStandbyPlan, setStandbyPlan, nextWake, validatePlanInput } from "./system/standby-plan.js";
import { z } from "zod";

export const systemRouter = Router();

systemRouter.get("/stats", async (_req, res) => {
  res.json(await getSystemStats());
});

// Live snapshot (sensors + ping run fresh on every call, ~2s worst case) —
// deliberately not read from the history store so the widget's "current
// values" are never more than a poll interval stale.
systemRouter.get("/health/current", async (_req, res) => {
  res.json(await captureCpuHealthSnapshot());
});

// Live up/down throughput on the physical interfaces, maintained by a
// background sampler (network-throughput.ts) so it's ready without waiting
// on a fresh measurement.
systemRouter.get("/network", (_req, res) => {
  res.json(getNetworkThroughput());
});

// Which model each Emmy lane runs on + a non-secret account inventory of the
// Emmy gateway (from data/model-status.json, refreshed by
// deploy/model-status-snapshot.sh). See system-models.ts.
systemRouter.get("/models", async (_req, res) => {
  const [status, override, lastAnswered, limit1, limit2] = await Promise.all([
    getModelStatus(),
    getModelOverride(),
    getLastAnsweredAbo(),
    getAboLimit(1),
    getAboLimit(2),
  ]);
  // General-chat Abo view (general-chat-turn.ts): which one goes first, which
  // one really answered last, and which is at its limit until when.
  const abos = {
    preferred: aboOfModel(override) ?? 1,
    lastAnswered: lastAnswered ? { abo: lastAnswered.abo, at: lastAnswered.at } : null,
    limitedUntil: { 1: limit1?.until ?? null, 2: limit2?.until ?? null },
  };
  res.json({ ...status, override, pickable: PICKABLE_MODELS, abos });
});

// Manual model override for the Overlay chat (Roadmap 5, interim). null clears it.
const overrideSchema = z.object({ model: z.string().nullable() });
systemRouter.post("/model-override", async (req, res) => {
  const parsed = overrideSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  try {
    await setModelOverride(parsed.data.model);
    res.json({ ok: true, model: parsed.data.model });
  } catch (err) {
    res.status(400).json({ error: "invalid_model", message: (err as Error).message });
  }
});

// Explicit "close" for a host terminal window, distinct from the pty ws's
// own "kill" message (the "Neu starten" escape hatch for a wedged shell):
// that one already tears the session down server-side, but the window's
// plain "X" button only ever removed it from the browser's own React state
// — the underlying tmux session (and whatever claude/openclaw CLI was still
// running in it) was deliberately left alive by pty.ws.ts's ws.on("close")
// handler, so a dropped connection (iPad backgrounded, tab reload) resumes
// instead of losing the work. That's right for an implicit disconnect, but
// wrong for an explicit close: every click on "Server-Terminal schließen"
// left the shell running forever with nothing pointing back at it, since
// opening a terminal again always hands out a fresh crypto.randomUUID() id
// (host-terminal.manager.ts). 27 of these had piled up by 2026-10-15,
// several hours-old idle `claude`/`openclaw` CLI sessions, with no way for
// the UI to reattach to any of them — every freshly opened terminal was
// empty, so nothing Aaron had been doing in an old one could ever continue.
systemRouter.post("/host-terminal/:id/close", (req, res) => {
  evictHostSession(req.params.id);
  res.json({ ok: true });
});

const MAX_HISTORY_HOURS = 24 * 31;

systemRouter.get("/health/history", async (req, res) => {
  const requestedHours = Number(req.query.hours);
  const hours = Math.min(Math.max(Number.isFinite(requestedHours) ? requestedHours : 24, 1), MAX_HISTORY_HOURS);
  res.json(await readCpuHealthHistory(hours * 60 * 60 * 1000));
});

// Pulls whatever branch /opt/overlay currently tracks — that branch is
// protected on GitHub (PR review required before anything lands on it, see
// docs/DEPLOYMENT.md section 15), so anything this pulls has already been
// reviewed. Same privilege-separation pattern as the security-scan trigger
// (security/security.routes.ts): this unprivileged web server can't rebuild
// itself (root-owned files, see SECURITY.md) or restart its own PM2 process
// under a different user, so it asks systemd to run the real, root-privileged
// unit via a narrowly scoped sudoers rule that allows nothing except this one
// command.
//
// --no-block is required here, unlike the security-scan trigger: the scan
// never touches this process, but the update unit's last step restarts THIS
// VERY SERVER (pm2 restart overlay). Without --no-block, "systemctl start"
// blocks until the unit finishes — which never happens from this request's
// point of view, because the process handling it gets killed by its own
// restart step first, and the connection just drops instead of returning a
// clean response. --no-block returns as soon as the job is queued, well
// before the restart, so the client gets a real "ok" before the server goes
// down for its own reload.
const OVERLAY_UPDATE_UNIT = "overlay-update.service";
const OVERLAY_UPDATE_TRIGGER_TIMEOUT_MS = 15_000;

systemRouter.post("/update", async (_req, res) => {
  try {
    const result = await runCommand("sudo", ["systemctl", "start", "--no-block", OVERLAY_UPDATE_UNIT], {
      timeoutMs: OVERLAY_UPDATE_TRIGGER_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      res.status(500).json({
        error: "trigger_failed",
        message: `sudo systemctl start --no-block ${OVERLAY_UPDATE_UNIT} fehlgeschlagen (exit ${result.exitCode}): ${result.stderr.slice(0, 500) || "siehe docs/DEPLOYMENT.md Abschnitt 15 (sudoers-Einrichtung)"}`,
      });
      return;
    }
    await appendAuditEntry({ type: "overlay_update_triggered" });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "trigger_failed", message: (err as Error).message });
  }
});

// Abends antippen: der Server holt ~30 min Wartung nach (Backups etc.),
// geht dann per rtcwake in S3-Standby und weckt sich zur gewählten Uhrzeit
// selbst wieder. Gleiche Privileg-Trennung wie /update: dieser unprivilegierte
// Web-User darf nur den root-Dienst anstoßen (server-standby@HHMM.service,
// eng gefasste sudoers-Regel in /etc/sudoers.d/overlay-standby). --no-block,
// weil der Dienst stundenlang blockiert (Suspend bis zum Weckalarm).
const STANDBY_WAKE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const STANDBY_TRIGGER_TIMEOUT_MS = 15_000;

// Weckplan (Standard-Weckzeit + Ausnahmen). Der automatische Nacht-Standby
// und der Knopf unten lesen beide diese eine Datei — vorher weckte die
// Automatik fest um 07:00, egal was im Panel stand. Siehe system/standby-plan.ts.
systemRouter.get("/standby/plan", async (_req, res) => {
  const plan = await getStandbyPlan();
  res.json({ plan, next: nextWake(plan) });
});

systemRouter.put("/standby/plan", async (req, res) => {
  const problem = validatePlanInput(req.body);
  if (problem) {
    res.status(400).json({ error: "invalid_plan", message: problem });
    return;
  }
  try {
    const plan = await setStandbyPlan(req.body);
    await appendAuditEntry({ type: "server_standby_plan_changed", detail: `${plan.standard}, ${plan.ausnahmen.length} Ausnahme(n)` });
    res.json({ plan, next: nextWake(plan) });
  } catch (err) {
    res.status(500).json({ error: "save_failed", message: (err as Error).message });
  }
});

// `{ plan: true }` = Weckzeitpunkt aus dem Weckplan (kann mehrere Tage
// entfernt sein). Die sudoers-Maske lässt nur vier Ziffern als Instanz zu,
// deshalb steht die sonst ungültige Uhrzeit 2400 für „nach Plan“ —
// server-standby.sh liest dann scripts/standby/weckplan.py.
const STANDBY_PLAN_INSTANCE = "2400";

systemRouter.post("/standby", async (req, res) => {
  const parsed = z.object({ wake: z.string().optional(), plan: z.boolean().optional() }).safeParse(req.body);
  const usePlan = parsed.success && parsed.data.plan === true;
  if (!parsed.success || (!usePlan && !STANDBY_WAKE_RE.test((parsed.data.wake ?? "").trim()))) {
    res.status(400).json({ error: "invalid_wake", message: "wake muss HH:MM sein (00:00–23:59), oder plan: true" });
    return;
  }
  const wake = usePlan ? "plan" : (parsed.data.wake ?? "").trim();
  const unit = `server-standby@${usePlan ? STANDBY_PLAN_INSTANCE : wake.replace(":", "")}.service`;
  try {
    const result = await runCommand("sudo", ["systemctl", "start", "--no-block", unit], {
      timeoutMs: STANDBY_TRIGGER_TIMEOUT_MS,
    });
    if (result.exitCode !== 0) {
      res.status(500).json({
        error: "trigger_failed",
        message: `sudo systemctl start --no-block ${unit} fehlgeschlagen (exit ${result.exitCode}): ${result.stderr.slice(0, 500) || "sudoers/Unit eingerichtet? scripts/standby/README.md"}`,
      });
      return;
    }
    await appendAuditEntry({ type: "server_standby_triggered", detail: wake });
    res.json({ ok: true, wake });
  } catch (err) {
    res.status(500).json({ error: "trigger_failed", message: (err as Error).message });
  }
});

// How the triggered run actually went. Needed because "queued" is all the
// trigger above can ever report: an update that dies in its first second
// (a checkout with local changes makes `git merge --ff-only` abort) used to
// be indistinguishable from one still building. Reading a unit's properties
// needs no privileges, so this one goes without sudo.
const OVERLAY_UPDATE_STATUS_TIMEOUT_MS = 5_000;

/**
 * The failing run's own output, so the message can name the actual cause
 * instead of guessing. Filtering by invocation id is what keeps this to the
 * run that just failed rather than mixing in last week's; like `systemctl
 * show` above it needs no privileges. Best-effort: if the journal can't be
 * read (no systemd-journald, restricted access), the caller falls back to the
 * generic hint rather than losing the status entirely.
 */
async function readUpdateJournal(invocationId: string | null): Promise<string | undefined> {
  if (!invocationId) return undefined;
  try {
    const result = await runCommand(
      "journalctl",
      [
        "-u",
        OVERLAY_UPDATE_UNIT,
        `_SYSTEMD_INVOCATION_ID=${invocationId}`,
        "-n",
        String(UPDATE_JOURNAL_LINES),
        "-o",
        "cat",
        "--no-pager",
      ],
      { timeoutMs: OVERLAY_UPDATE_STATUS_TIMEOUT_MS },
    );
    return result.stdout || undefined;
  } catch {
    return undefined;
  }
}

systemRouter.get("/update/status", async (_req, res) => {
  try {
    const result = await runCommand(
      "systemctl",
      ["show", OVERLAY_UPDATE_UNIT, `--property=${UPDATE_UNIT_PROPERTIES}`],
      { timeoutMs: OVERLAY_UPDATE_STATUS_TIMEOUT_MS },
    );
    const status = parseUpdateUnitStatus(result.stdout);
    const journal = status.state === "failed" ? await readUpdateJournal(status.invocationId) : undefined;
    res.json({
      ...status,
      ...(status.state === "failed" ? { message: describeUpdateFailure(status, journal) } : {}),
    });
  } catch (err) {
    // No systemd, unit not installed, systemctl missing: not knowing the state
    // is its own answer — the client falls back to waiting for the restart.
    res.status(503).json({ error: "status_unavailable", message: (err as Error).message });
  }
});
