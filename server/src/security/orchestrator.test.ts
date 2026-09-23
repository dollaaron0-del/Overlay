import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

let tmpCwd: string;
let originalCwd: string;
let originalPath: string | undefined;
let orchestrator: typeof import("./orchestrator.js");
let store: typeof import("./report-store.js");
let registry: typeof import("../projects/projects.registry.js");

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-orchestrator-test-"));
  process.chdir(tmpCwd);

  process.env.APPS_ROOT = tmpCwd;
  process.env.SESSION_SECRET = "test-session-secret-not-for-prod";
  process.env.ADMIN_USERNAME = "admin";
  process.env.ADMIN_PASSWORD_HASH = "$2b$04$0000000000000000000000000000000000000000000000000000";
  // clamscan/rkhunter/chkrootkit/lynis/ss must resolve to "not found" for
  // this test's assumptions to hold — that's exactly the "tool not
  // installed" path it wants to exercise, alongside a real npm-audit and a
  // real apt-updates run. Relying on those binaries simply being absent from
  // whatever machine happens to run the test suite is not safe: on a real
  // Overlay host (the actual target of the security-scan feature) they are
  // installed, and orchestrator.runScan() then shells out for real —
  // clamscan in particular means a full, unthrottled scan of the entire
  // root filesystem. Pin PATH to an isolated directory containing only
  // symlinks to the handful of binaries this test actually wants to find
  // (apt, npm, node — resolved via the *original* PATH before overriding
  // it), so the "not installed" tools stay reliably not-found regardless of
  // what's on the host.
  originalPath = process.env.PATH;
  const isolatedBin = path.join(tmpCwd, "isolated-bin");
  await fs.mkdir(isolatedBin);
  for (const bin of ["apt", "npm", "node"]) {
    const real = execFileSync("which", [bin], { env: { PATH: originalPath ?? "" } }).toString().trim();
    await fs.symlink(real, path.join(isolatedBin, bin));
  }
  process.env.PATH = isolatedBin;
  process.env.LYNIS_REPORT_PATH = path.join(tmpCwd, "lynis-report.dat");

  const projectDir = path.join(tmpCwd, "trivial-app");
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, "package.json"),
    JSON.stringify({ name: "trivial-app", version: "1.0.0" }),
  );

  registry = await import("../projects/projects.registry.js");
  await registry.addProject({
    id: "trivial-app",
    dirName: "trivial-app",
    pm2Name: "trivial-app",
    startScript: "node index.js",
  });

  orchestrator = await import("./orchestrator.js");
  store = await import("./report-store.js");
});

after(async () => {
  process.chdir(originalCwd);
  process.env.PATH = originalPath;
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

test("runScan produces a report with one entry per tool", async () => {
  const report = await orchestrator.runScan();
  const toolNames = report.tools.map((t) => t.tool).sort();
  assert.deepEqual(toolNames, [
    "aide",
    "apt-updates",
    "chkrootkit",
    "clamav",
    "listening-ports",
    "lynis",
    "npm-audit",
    "rkhunter",
    "trivy",
  ]);
});

test("onProgress is called once per stage, in order, with a consistent totalSteps", async () => {
  const calls: Array<{ step: number; totalSteps: number; tool: string }> = [];
  await orchestrator.runScan((info) => calls.push(info));

  assert.equal(calls.length, 10); // 9 tool stages + the final llm-triage stage
  assert.ok(calls.every((c) => c.totalSteps === 10));
  assert.deepEqual(
    calls.map((c) => c.step),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  assert.deepEqual(calls.map((c) => c.tool), [
    "clamav",
    "rkhunter",
    "chkrootkit",
    "lynis",
    "aide",
    "trivy",
    "npm-audit",
    "apt-updates",
    "listening-ports",
    "llm-triage",
  ]);
});

test("missing native tools are reported as 'skipped', not 'error'", { timeout: 20_000 }, async () => {
  const report = await orchestrator.runScan();
  for (const toolName of ["clamav", "rkhunter", "chkrootkit", "listening-ports", "aide", "trivy"]) {
    const result = report.tools.find((t) => t.tool === toolName);
    assert.ok(result, `expected a result for ${toolName}`);
    assert.equal(result.status, "skipped", `${toolName} should be skipped, not errored, when not installed`);
    assert.match(result.note ?? "", /nicht installiert/);
  }
});

test("lynis is skipped too (binary missing), independent of the report-file read path", async () => {
  const report = await orchestrator.runScan();
  const lynis = report.tools.find((t) => t.tool === "lynis");
  assert.ok(lynis);
  assert.equal(lynis.status, "skipped");
});

test("npm-audit actually runs against a real registered project", { timeout: 30_000 }, async () => {
  const report = await orchestrator.runScan();
  const npmAudit = report.tools.find((t) => t.tool === "npm-audit");
  assert.ok(npmAudit);
  // A trivial package.json with zero dependencies has zero vulnerabilities.
  assert.equal(npmAudit.status, "ok");
  assert.equal(npmAudit.findings.length, 0);
});

test("apt-updates actually runs against the real system (apt is installed in this sandbox)", { timeout: 60_000 }, async () => {
  const report = await orchestrator.runScan();
  const aptUpdates = report.tools.find((t) => t.tool === "apt-updates");
  assert.ok(aptUpdates);
  // Unlike clamscan/rkhunter/etc, apt genuinely exists here, so this should
  // never be "skipped" — either "ok" (nothing upgradable) or "findings".
  assert.ok(["ok", "findings"].includes(aptUpdates.status));
});

test("the report is persisted and retrievable via the report store", async () => {
  const report = await orchestrator.runScan();
  const loaded = await store.getReport(report.id);
  assert.ok(loaded);
  assert.equal(loaded.id, report.id);
  assert.deepEqual(loaded.summary, report.summary);
});

test("summary counts are consistent with the individual tool findings", async () => {
  const report = await orchestrator.runScan();
  const expectedTotal = report.tools.reduce((sum, t) => sum + t.findings.length, 0);
  const summedCounts = Object.values(report.summary).reduce((a, b) => a + b, 0);
  assert.equal(summedCounts, expectedTotal);
});

test("llmTriage is skipped when OLLAMA_MODEL isn't configured, and never affects the summary", async () => {
  const report = await orchestrator.runScan();
  assert.ok(report.llmTriage);
  assert.equal(report.llmTriage.status, "skipped");
  assert.match(report.llmTriage.note ?? "", /nicht konfiguriert/);
  // The severity summary must be computed purely from tools[], regardless
  // of whether/how the LLM stage ran — this is the safety boundary that
  // keeps the LLM advisory-only.
  const expectedTotal = report.tools.reduce((sum, t) => sum + t.findings.length, 0);
  const summedCounts = Object.values(report.summary).reduce((a, b) => a + b, 0);
  assert.equal(summedCounts, expectedTotal);
});

test("an aide run that fails itself (exit >= 14) is an error, not a clean 'ok'", { timeout: 30_000 }, async () => {
  // Real-world case (23.09.2026): `aide --check` without --config exits 17 with
  // empty stdout; that parsed to zero findings and was reported "ok" nightly.
  const fakeAide = path.join(tmpCwd, "isolated-bin", "aide");
  await fs.writeFile(fakeAide, "#!/bin/sh\necho 'ERROR: missing configuration' >&2\nexit 17\n", { mode: 0o755 });
  try {
    const report = await orchestrator.runScan();
    const aide = report.tools.find((t) => t.tool === "aide");
    assert.ok(aide);
    assert.equal(aide.status, "error");
    assert.match(aide.note ?? "", /Exit 17/);
  } finally {
    await fs.rm(fakeAide, { force: true });
  }
});
