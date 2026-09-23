import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// STORE_FILE is computed once at module-import time from process.cwd() (same
// pattern as audit-log.test.ts) — the module must be imported dynamically,
// after chdir, not statically at the top of this file.
let tmpCwd: string;
let originalCwd: string;
let createDecision: typeof import("./agent-decisions-store.js").createDecision;
let listDecisions: typeof import("./agent-decisions-store.js").listDecisions;

before(async () => {
  originalCwd = process.cwd();
  tmpCwd = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-agent-decisions-test-"));
  process.chdir(tmpCwd);
  ({ createDecision, listDecisions } = await import("./agent-decisions-store.js"));
});

after(async () => {
  process.chdir(originalCwd);
  await fs.rm(tmpCwd, { recursive: true, force: true });
});

const decisionInput = (i: number) => ({
  agentId: "test-agent",
  title: `decision-${i}`,
  outcome: "ok",
  reasoning: "because",
  sources: [],
});

test("concurrent createDecision calls all survive, in memory and on disk", async () => {
  await Promise.all([1, 2, 3, 4, 5].map((i) => createDecision(decisionInput(i))));

  const decisions = await listDecisions();
  assert.equal(decisions.length, 5);
  const titles = new Set(decisions.map((d) => d.title));
  assert.equal(titles.size, 5);

  const raw = await fs.readFile(path.join(tmpCwd, "data", "agent-decisions.json"), "utf8");
  const onDisk = JSON.parse(raw) as { decisions: unknown[] };
  assert.equal(onDisk.decisions.length, 5);
});
