import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Finding, LlmTriage, ScanReport, ToolResult } from "@overlay/shared";
import { summarize } from "@overlay/shared";
import { config } from "../config.js";
import { listProjects, resolveProjectDir } from "../projects/projects.registry.js";
import { runCommand } from "./run-tool.js";
import { parseClamAvOutput } from "./parsers/clamav.js";
import { parseRkhunterOutput } from "./parsers/rkhunter.js";
import { parseChkrootkitOutput } from "./parsers/chkrootkit.js";
import { parseLynisReport } from "./parsers/lynis.js";
import { parseNpmAuditOutput } from "./parsers/npm-audit.js";
import { parseListeningPorts } from "./parsers/listening-ports.js";
import { parseAideOutput } from "./parsers/aide.js";
import { parseTrivyOutput } from "./parsers/trivy.js";
import { parseAptUpgradable } from "./parsers/apt-updates.js";
import { generateOllamaCompletion, OllamaUnavailableError } from "./ollama-client.js";
import { buildTriagePrompt } from "./triage-prompt.js";
import { makeReportId, saveReport } from "./report-store.js";

const RAW_OUTPUT_TRUNCATE_BYTES = 20_000;

async function runStage(
  tool: string,
  run: () => Promise<{ stdout: string }>,
  parse: (stdout: string) => Finding[],
): Promise<ToolResult> {
  const start = Date.now();
  try {
    const { stdout } = await run();
    const findings = parse(stdout);
    return {
      tool,
      status: findings.length > 0 ? "findings" : "ok",
      findings,
      raw: stdout.slice(0, RAW_OUTPUT_TRUNCATE_BYTES),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const isMissingTool = (err as NodeJS.ErrnoException).code === "ENOENT";
    return {
      tool,
      status: isMissingTool ? "skipped" : "error",
      findings: [],
      note: isMissingTool
        ? `Tool nicht installiert oder nicht im PATH (${(err as Error).message})`
        : (err as Error).message,
      durationMs: Date.now() - start,
    };
  }
}

// Directory *names* skipped on the full-filesystem pass below: large,
// regenerable, or already-covered-elsewhere content (Ollama's model blobs,
// Python/Node virtualenvs, node_modules — already covered by npm-audit
// above — and backup archives) that just cost CPU/RAM without adding real
// malware-detection value.
const CLAM_SKIP_DIR_NAMES = ["node_modules", "venv", ".venv", "ollama", ".ollama"];

// `nice`'s argv for wrapping the full-system pass, so it doesn't starve
// everything else sharing this box while it runs.
const NICE_IONICE_ARGS = ["-n", "19", "ionice", "-c3"];

function withOr(flag: string, values: string[]): string[] {
  return values.flatMap((v, i) => (i === 0 ? [flag, v] : ["-o", flag, v]));
}

function findFullSystemFilesArgs(scanPath: string): string[] {
  return [
    scanPath,
    "(", ...withOr("-path", ["/proc", "/sys", "/dev", "/run"]), ")", "-prune", "-o",
    "(", ...withOr("-name", CLAM_SKIP_DIR_NAMES), "-o", "-iname", "*backup*", ")", "-prune", "-o",
    "-type", "f", "-print",
  ];
}

function clamscanExcludeDirArgs(): string[] {
  const names = CLAM_SKIP_DIR_NAMES.map((n) => n.replace(/^\./, "\\.")).join("|");
  return ["--exclude-dir=^/(proc|sys|dev|run)", `--exclude-dir=/(${names})$`, "--exclude-dir=[Bb]ackup"];
}

async function isClamdReachable(): Promise<boolean> {
  try {
    const { exitCode } = await runCommand("clamdscan", ["--ping", "1"], { timeoutMs: 5_000 });
    return exitCode === 0;
  } catch {
    return false; // clamdscan missing, or clamd not responding — use the clamscan fallback below
  }
}

/**
 * Scans the whole filesystem through the already-running clamd daemon
 * instead of a standalone clamscan: clamd already holds the virus database
 * in memory (kept warm for on-access scanning), so this avoids loading a
 * second, independent ~1GB copy of the same database just for this one
 * nightly pass. `find` (run as this root-owned process) produces the file
 * list so the exclusions above apply consistently; `--fdpass` lets clamd
 * (which runs as an unprivileged user) read files via a file descriptor
 * this process opened, and `--multiscan` uses clamd's worker threads
 * (MaxThreads in clamd.conf) instead of scanning single-threaded.
 */
async function runClamdscanFullSystem(): Promise<{ stdout: string }> {
  const fileListPath = path.join(os.tmpdir(), `overlay-clamscan-filelist-${process.pid}.txt`);
  try {
    const { stdout: fileList } = await runCommand(
      "nice",
      [...NICE_IONICE_ARGS, "find", ...findFullSystemFilesArgs(config.FULL_SYSTEM_SCAN_PATH)],
      { timeoutMs: 30 * 60_000, maxBufferBytes: 256 * 1024 * 1024 },
    );
    await fs.writeFile(fileListPath, fileList);
    return runCommand(
      "nice",
      [...NICE_IONICE_ARGS, "clamdscan", "--fdpass", "--multiscan", "-i", "--stdout", "-f", fileListPath],
      { timeoutMs: 6 * 60 * 60_000 },
    );
  } finally {
    await fs.rm(fileListPath, { force: true });
  }
}

async function runClamAvStage(): Promise<ToolResult> {
  return runStage(
    "clamav",
    async () => {
      // Best-effort signature update; freshclam can legitimately fail (rate
      // limits, no network yet) without that invalidating the scan itself.
      await runCommand("freshclam", [], { timeoutMs: 5 * 60_000 }).catch(() => undefined);

      if (await isClamdReachable()) {
        return runClamdscanFullSystem();
      }

      // clamd isn't running — fall back to a standalone scan, reniced so it
      // doesn't starve everything else sharing this box during the day.
      return runCommand(
        "nice",
        [...NICE_IONICE_ARGS, "clamscan", "-r", "-i", "--stdout", ...clamscanExcludeDirArgs(), config.FULL_SYSTEM_SCAN_PATH],
        { timeoutMs: 6 * 60 * 60_000 },
      );
    },
    parseClamAvOutput,
  );
}

async function runRkhunterStage(): Promise<ToolResult> {
  return runStage(
    "rkhunter",
    () => runCommand("rkhunter", ["--check", "--skip-keypress", "--report-warnings-only"], { timeoutMs: 30 * 60_000 }),
    parseRkhunterOutput,
  );
}

async function runChkrootkitStage(): Promise<ToolResult> {
  return runStage("chkrootkit", () => runCommand("chkrootkit", [], { timeoutMs: 15 * 60_000 }), parseChkrootkitOutput);
}

async function runLynisStage(): Promise<ToolResult> {
  const start = Date.now();
  try {
    await runCommand("lynis", ["audit", "system", "--quiet", "--no-colors"], { timeoutMs: 30 * 60_000 });
    const reportDat = await fs.readFile(config.LYNIS_REPORT_PATH, "utf8");
    const findings = parseLynisReport(reportDat);
    return {
      tool: "lynis",
      status: findings.length > 0 ? "findings" : "ok",
      findings,
      raw: reportDat.slice(0, RAW_OUTPUT_TRUNCATE_BYTES),
      durationMs: Date.now() - start,
    };
  } catch (err) {
    const isMissingTool = (err as NodeJS.ErrnoException).code === "ENOENT";
    return {
      tool: "lynis",
      status: isMissingTool ? "skipped" : "error",
      findings: [],
      note: isMissingTool
        ? `Tool nicht installiert oder nicht im PATH (${(err as Error).message})`
        : (err as Error).message,
      durationMs: Date.now() - start,
    };
  }
}

async function runNpmAuditStage(): Promise<ToolResult> {
  const start = Date.now();
  const findings: Finding[] = [];
  const notes: string[] = [];

  const projects = await listProjects();
  for (const project of projects) {
    const projectDir = resolveProjectDir(project);
    const hasPackageJson = await fs
      .stat(`${projectDir}/package.json`)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!hasPackageJson) continue;

    try {
      const { stdout } = await runCommand("npm", ["audit", "--json"], {
        cwd: projectDir,
        timeoutMs: 2 * 60_000,
      });
      findings.push(...parseNpmAuditOutput(stdout, project.dirName));
    } catch (err) {
      notes.push(`${project.dirName}: ${(err as Error).message}`);
    }
  }

  return {
    tool: "npm-audit",
    status: findings.length > 0 ? "findings" : "ok",
    findings,
    note: notes.length > 0 ? notes.join("; ") : undefined,
    durationMs: Date.now() - start,
  };
}

/** AIDE exit codes 0-7 are a bitmask of detected changes; 14+ mean AIDE itself failed. */
export const AIDE_FIRST_ERROR_EXIT = 14;

async function runAideStage(): Promise<ToolResult> {
  return runStage(
    "aide",
    async () => {
      const result = await runCommand("aide", ["--check"], { timeoutMs: 60 * 60_000 });
      // Without this, a failed run (e.g. exit 17 "missing configuration") had empty
      // stdout, parsed to zero findings and was reported as "ok" every night.
      if (result.exitCode !== null && result.exitCode >= AIDE_FIRST_ERROR_EXIT) {
        throw new Error(`aide --check scheiterte (Exit ${result.exitCode}): ${result.stderr.trim().slice(0, 300)}`);
      }
      return result;
    },
    parseAideOutput,
  );
}

async function runTrivyStage(): Promise<ToolResult> {
  return runStage(
    "trivy",
    () =>
      runCommand("trivy", ["rootfs", "--format", "json", "--quiet", config.FULL_SYSTEM_SCAN_PATH], {
        timeoutMs: 60 * 60_000,
      }),
    parseTrivyOutput,
  );
}

async function runAptUpdatesStage(): Promise<ToolResult> {
  // Deliberately does NOT run `apt-get update` first: that hits the network
  // and can take a while, and standard Debian/Ubuntu installs already
  // refresh the package index daily via apt-daily.timer — this just reads
  // whatever index is already on disk, same information a `cron`-triggered
  // `apt-get update` would have prepared hours earlier.
  return runStage("apt-updates", () => runCommand("apt", ["list", "--upgradable"], { timeoutMs: 60_000 }), parseAptUpgradable);
}

async function runListeningPortsStage(): Promise<ToolResult> {
  const configuredHosts = config.SECURITY_SCAN_ALLOWED_HOSTS
    ? config.SECURITY_SCAN_ALLOWED_HOSTS.split(",")
        .map((h) => h.trim())
        .filter(Boolean)
    : [config.BIND_ADDRESS];
  const expectedListeners = config.SECURITY_SCAN_EXPECTED_LISTENERS.split(",")
    .map((e) => e.trim())
    .filter(Boolean);

  return runStage(
    "listening-ports",
    () => runCommand("ss", ["-tulpn"], { timeoutMs: 30_000 }),
    (stdout) => parseListeningPorts(stdout, configuredHosts, expectedListeners),
  );
}

/**
 * Advisory-only LLM triage over the findings the deterministic tools above
 * already produced. Deliberately runs LAST and deliberately never feeds back
 * into `tools` or the severity summary — see the LlmTriage doc comment in
 * shared/src/security-types.ts for why.
 */
export async function runLlmTriageStage(tools: ToolResult[]): Promise<LlmTriage> {
  const start = Date.now();

  if (!config.OLLAMA_MODEL) {
    return { status: "skipped", note: "OLLAMA_MODEL nicht konfiguriert", durationMs: Date.now() - start };
  }

  const totalFindings = tools.reduce((sum, t) => sum + t.findings.length, 0);
  if (totalFindings === 0) {
    return {
      status: "ok",
      model: config.OLLAMA_MODEL,
      text: "Keine Funde in dieser Nacht — keine Einschätzung nötig.",
      durationMs: Date.now() - start,
    };
  }

  try {
    const prompt = buildTriagePrompt(tools);
    const text = await generateOllamaCompletion(
      config.OLLAMA_BASE_URL,
      config.OLLAMA_MODEL,
      prompt,
      config.OLLAMA_TIMEOUT_MS,
    );
    return { status: "ok", model: config.OLLAMA_MODEL, text, durationMs: Date.now() - start };
  } catch (err) {
    const isUnavailable = err instanceof OllamaUnavailableError;
    return {
      status: isUnavailable ? "skipped" : "error",
      model: config.OLLAMA_MODEL,
      note: isUnavailable ? `Ollama nicht erreichbar: ${(err as Error).message}` : (err as Error).message,
      durationMs: Date.now() - start,
    };
  }
}

export interface ScanStepInfo {
  step: number; // 1-based
  totalSteps: number;
  tool: string;
}

const SCAN_STAGES: Array<{ tool: string; run: () => Promise<ToolResult> }> = [
  { tool: "clamav", run: runClamAvStage },
  { tool: "rkhunter", run: runRkhunterStage },
  { tool: "chkrootkit", run: runChkrootkitStage },
  { tool: "lynis", run: runLynisStage },
  { tool: "aide", run: runAideStage },
  { tool: "trivy", run: runTrivyStage },
  { tool: "npm-audit", run: runNpmAuditStage },
  { tool: "apt-updates", run: runAptUpdatesStage },
  { tool: "listening-ports", run: runListeningPortsStage },
];

/**
 * `onProgress`, if given, is called right before each stage (including the
 * final LLM triage stage) starts — used by cli.ts to write a step-progress
 * file for the dashboard, since the scan runs as its own separate process
 * with no other way to report live status. Firing it is best-effort from
 * the caller's side; a failure to record progress must never affect the
 * scan itself.
 */
export async function runScan(onProgress?: (info: ScanStepInfo) => void): Promise<ScanReport> {
  const id = makeReportId();
  const startedAt = new Date().toISOString();
  const start = Date.now();
  const totalSteps = SCAN_STAGES.length + 1; // + the LLM triage stage

  const tools: ToolResult[] = [];
  for (let i = 0; i < SCAN_STAGES.length; i++) {
    onProgress?.({ step: i + 1, totalSteps, tool: SCAN_STAGES[i].tool });
    tools.push(await SCAN_STAGES[i].run());
  }

  onProgress?.({ step: totalSteps, totalSteps, tool: "llm-triage" });
  const llmTriage = await runLlmTriageStage(tools);

  const finishedAt = new Date().toISOString();
  const report: ScanReport = {
    id,
    startedAt,
    finishedAt,
    durationSeconds: Math.round((Date.now() - start) / 1000),
    tools,
    summary: summarize(tools),
    llmTriage,
  };

  await saveReport(report);
  return report;
}
