import { Router } from "express";
import { config } from "../config.js";
import { getProject, resolveProjectDir } from "../projects/projects.registry.js";
import { isProgramId } from "../programs/programs.js";
import { describeProcess, restartProcess, startProcess, statusOf, stopProcess } from "../pm2/pm2.service.js";
import { systemdAction, systemdStatus } from "../systemd/systemd.service.js";
import { systemdUserAction, systemdUserStatus } from "../systemduser/systemduser.service.js";
import { pm2RootAction, pm2RootStatus } from "../pm2root/pm2root.service.js";
import { isDeployRunning } from "../projects/deploy-log-bus.js";
import { runProjectDeploy } from "../projects/deploy-service.js";
import { runBackupJob } from "../backup/backup-job.js";
import { runCommand } from "../security/run-tool.js";
import { appendAuditEntry } from "../audit/audit-log.js";
import { publishKioskFocus } from "../emmy/kiosk-focus.js";
import { publishKioskZettelSplit } from "../emmy/kiosk-zettel.js";
import { isKioskConnected } from "../emmy/kiosk-presence.js";

export const automationRouter = Router();

// Same unit the sudoers-gated manual trigger in security.routes.ts starts —
// see that file for why the scan can't just run in-process here.
const SECURITY_SCAN_UNIT = "overlay-security-scan.service";

// Distinguishes actions taken via the token-authenticated automation API
// from ones taken by a logged-in human, in the audit log.
const ACTOR = "automation";

automationRouter.get("/projects/:id/status", async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (project.kind === "systemd") {
    res.json({ status: await systemdStatus(project.systemdUnit!) });
    return;
  }
  if (project.kind === "systemd-user") {
    res.json({ status: await systemdUserStatus(project.systemdUserUnit!) });
    return;
  }
  if (project.kind === "pm2-root") {
    res.json({ status: await pm2RootStatus(project.pm2RootName!) });
    return;
  }
  const desc = await describeProcess(project.pm2Name!);
  res.json({ status: statusOf(desc) });
});

automationRouter.post("/projects/:id/start", async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    if (project.kind === "systemd") {
      await systemdAction(project.systemdUnit!, "start");
    } else if (project.kind === "systemd-user") {
      await systemdUserAction(project.systemdUserUnit!, "start");
    } else if (project.kind === "pm2-root") {
      await pm2RootAction(project.pm2RootName!, "start");
    } else {
      const [script, ...args] = project.startScript!.split(" ");
      await startProcess({ name: project.pm2Name!, script, args, cwd: resolveProjectDir(project) });
    }
    await appendAuditEntry({ type: "project_start", actor: ACTOR, detail: project.id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "start_failed", message: (err as Error).message });
  }
});

automationRouter.post("/projects/:id/stop", async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    if (project.kind === "systemd") {
      await systemdAction(project.systemdUnit!, "stop");
    } else if (project.kind === "systemd-user") {
      await systemdUserAction(project.systemdUserUnit!, "stop");
    } else if (project.kind === "pm2-root") {
      await pm2RootAction(project.pm2RootName!, "stop");
    } else {
      await stopProcess(project.pm2Name!);
    }
    await appendAuditEntry({ type: "project_stop", actor: ACTOR, detail: project.id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "stop_failed", message: (err as Error).message });
  }
});

automationRouter.post("/projects/:id/restart", async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  try {
    if (project.kind === "systemd") {
      await systemdAction(project.systemdUnit!, "restart");
    } else if (project.kind === "systemd-user") {
      await systemdUserAction(project.systemdUserUnit!, "restart");
    } else if (project.kind === "pm2-root") {
      await pm2RootAction(project.pm2RootName!, "restart");
    } else {
      await restartProcess(project.pm2Name!);
    }
    await appendAuditEntry({ type: "project_restart", actor: ACTOR, detail: project.id });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "restart_failed", message: (err as Error).message });
  }
});

automationRouter.post("/projects/:id/deploy", async (req, res) => {
  const project = await getProject(req.params.id);
  if (!project) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  if (!project.deployScript) {
    res.status(400).json({ error: "no_deploy_script" });
    return;
  }
  if (isDeployRunning(project.id)) {
    res.status(409).json({ error: "deploy_already_running" });
    return;
  }

  const result = await runProjectDeploy(project, ACTOR);
  res.json({ ok: result.success, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode });
});

automationRouter.post("/backup", async (_req, res) => {
  if (!config.RESTIC_REPOSITORY) {
    res.status(400).json({ error: "not_configured" });
    return;
  }
  runBackupJob().catch((err) => console.error("[automation] backup trigger failed", err));
  await appendAuditEntry({ type: "backup_triggered", actor: ACTOR });
  res.json({ ok: true });
});

automationRouter.post("/scan", async (_req, res) => {
  try {
    const result = await runCommand("sudo", ["systemctl", "start", SECURITY_SCAN_UNIT], { timeoutMs: 15_000 });
    if (result.exitCode !== 0) {
      res.status(500).json({
        error: "trigger_failed",
        message: `sudo systemctl start ${SECURITY_SCAN_UNIT} fehlgeschlagen (exit ${result.exitCode}): ${result.stderr.slice(0, 500) || "siehe docs/DEPLOYMENT.md Abschnitt 7.5 (sudoers-Einrichtung)"}`,
      });
      return;
    }
    await appendAuditEntry({ type: "scan_triggered", actor: ACTOR });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: "trigger_failed", message: (err as Error).message });
  }
});

// Lets a local backend (currently just KI-Nachhilfe's notifyOverlayKiosk(),
// same box, no browser involved — see its server.js) tell the kiosk display
// to show one of its own pages full-screen while Aaron is actively learning
// there, and to go back when he's done. Delivery is kiosk-only — see
// ws.server.ts's isKiosk check — so this never pops anything up on the iPad
// or any other device that happens to have the Overlay open.
automationRouter.post("/kiosk/focus-program", (req, res) => {
  const { id, path } = req.body ?? {};
  if (!isProgramId(id) || typeof path !== "string" || !path.startsWith("/")) {
    res.status(400).json({ error: "bad_request" });
    return;
  }
  publishKioskFocus(`/x/${id}${path}`);
  res.json({ ok: true });
});

automationRouter.post("/kiosk/unfocus-program", (_req, res) => {
  publishKioskFocus(null);
  res.json({ ok: true });
});

// Auftrag 6 (06.12.2026): non-covering counterpart to focus-program — shows
// the given same-origin path (always the KI-Nachhilfe Spickzettel-Anzeige
// today) as a right-half panel next to whatever's already on the kiosk
// screen (notably the ki-nachhilfe Lernprogramm-Fenster, which gets shrunk
// to the left half for as long as the panel is open — see
// EmmyChatApp.tsx's splitLeft handling on DashboardWindow). Always
// ki-nachhilfe-scoped — unlike focus-program there's no second caller today,
// so no need for a generic program id in the payload.
automationRouter.post("/kiosk/zettel-split", (req, res) => {
  const { path } = req.body ?? {};
  if (typeof path !== "string" || !path.startsWith("/")) {
    res.status(400).json({ error: "bad_request" });
    return;
  }
  publishKioskZettelSplit(`/x/ki-nachhilfe${path}`);
  res.json({ ok: true });
});

automationRouter.post("/kiosk/zettel-unsplit", (_req, res) => {
  publishKioskZettelSplit(null);
  res.json({ ok: true });
});

// Lets KI-Nachhilfe decide whether to even show its ⇄-button: no point
// offering "Zettel aufs Display" if no kiosk tab is open to receive it.
automationRouter.get("/kiosk/status", (_req, res) => {
  res.json({ connected: isKioskConnected() });
});
