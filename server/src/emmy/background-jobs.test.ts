import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  listBackgroundJobs,
  hideBackgroundJob,
  hideFinishedBackgroundJobs,
  requestBackgroundJobStart,
  JobActionError,
} from "./background-jobs.js";

let dir: string;
const NOW = Date.parse("2026-11-15T15:00:00+01:00");
const alive = (pid: number) => pid === 111;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "overlay-jobs-test-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

async function job(unit: string, extra: Record<string, unknown> = {}, progress?: string, ageMs = 0) {
  const body = { name: `Job ${unit}`, unit, log: "/x/worker.log", chat: "c1", workdir: "/w", started: "2026-11-15T14:00:00+01:00", status: "laeuft", pid: 111, ...extra };
  const file = path.join(dir, `${unit}.json`);
  await fs.writeFile(file, JSON.stringify(body));
  if (progress !== undefined) await fs.writeFile(path.join(dir, `${unit}.progress`), progress);
  if (ageMs) {
    const t = new Date(NOW - ageMs);
    await fs.utimes(file, t, t);
    if (progress !== undefined) await fs.utimes(path.join(dir, `${unit}.progress`), t, t);
  }
}

test("returns a living job with last progress line and count, never the log", async () => {
  await job("claude-worker-1-1", {}, "Schritt eins\nSchritt zwei\n");
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, "laeuft");
  assert.equal(jobs[0].lastProgress, "Schritt zwei");
  assert.equal(jobs[0].progressCount, 2);
  assert.deepEqual(jobs[0].progress, ["Schritt eins", "Schritt zwei"]);
  assert.equal("log" in jobs[0], false);
});

test("a running job whose pid is gone is reported as unterbrochen", async () => {
  await job("claude-worker-1-2", { pid: 999999 });
  const [j] = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.equal(j.status, "unterbrochen");
});

test("a running job without pid stays laeuft; finished jobs ignore the pid", async () => {
  await job("claude-worker-1-3", { pid: undefined });
  await job("claude-worker-1-4", { status: "fertig", pid: 999999, ended: "2026-11-15T14:30:00+01:00", exit: 0 });
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  const by = Object.fromEntries(jobs.map((j) => [j.unit, j]));
  assert.equal(by["claude-worker-1-3"].status, "laeuft");
  assert.equal(by["claude-worker-1-4"].status, "fertig");
});

test("skips broken, half-written and mismatching files without throwing", async () => {
  await fs.writeFile(path.join(dir, "claude-worker-2-1.json"), '{"name": "halb');
  await fs.writeFile(path.join(dir, "claude-worker-2-2.json"), "null");
  await fs.writeFile(path.join(dir, "claude-worker-2-3.json"), JSON.stringify({ unit: "claude-worker-9-9", started: "2026-11-15T14:00:00+01:00" }));
  await fs.writeFile(path.join(dir, "claude-worker-2-4.json"), JSON.stringify({ unit: "claude-worker-2-4", started: "kaputt" }));
  await job("claude-worker-2-5");
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.deepEqual(jobs.map((j) => j.unit), ["claude-worker-2-5"]);
});

test("ignores files whose names are not a worker unit (path check)", async () => {
  await fs.writeFile(path.join(dir, "evil.json"), JSON.stringify({ unit: "evil", started: "2026-11-15T14:00:00+01:00" }));
  await fs.writeFile(path.join(dir, "claude-worker-1-1x.json"), JSON.stringify({ unit: "claude-worker-1-1x", started: "2026-11-15T14:00:00+01:00" }));
  await job("claude-worker-3-1", { unit: "../../etc/passwd" });
  assert.deepEqual(await listBackgroundJobs({ dir, now: NOW, pidAlive: alive }), []);
});

test("newest first; finished jobs older than 24 h are left out", async () => {
  await job("claude-worker-4-1", { started: "2026-11-15T10:00:00+01:00" });
  await job("claude-worker-4-2", { started: "2026-11-15T13:00:00+01:00" });
  await job("claude-worker-4-3", { status: "fertig", ended: "2026-11-13T10:00:00+01:00" });
  await job("claude-worker-4-4", { status: "fertig", ended: "2026-11-15T09:00:00+01:00" });
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.deepEqual(jobs.map((j) => j.unit), ["claude-worker-4-4", "claude-worker-4-2", "claude-worker-4-1"]);
});

test("deletes worker files older than 14 days, leaves everything else alone", async () => {
  const old = 15 * 24 * 3600_000;
  await job("claude-worker-5-1", { status: "fertig" }, "alt\n", old);
  await job("claude-worker-5-2", {}, "neu\n");
  await fs.writeFile(path.join(dir, "notes.json"), "{}");
  const t = new Date(NOW - old);
  await fs.utimes(path.join(dir, "notes.json"), t, t);
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.deepEqual(jobs.map((j) => j.unit), ["claude-worker-5-2"]);
  const left = (await fs.readdir(dir)).sort();
  assert.deepEqual(left, ["claude-worker-5-2.json", "claude-worker-5-2.progress", "notes.json"]);
});

test("missing directory gives an empty list", async () => {
  assert.deepEqual(await listBackgroundJobs({ dir: path.join(dir, "nope"), now: NOW }), []);
});

test("a living job with wartet_bis in the future is pausiert and can be started now", async () => {
  await job("claude-worker-5-1", { wartet_bis: "2026-11-15T15:10:00+01:00" });
  const [j] = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.equal(j.status, "pausiert");
  assert.equal(j.pausedUntil, "2026-11-15T15:10:00+01:00");
  assert.equal(j.canStart, true);
  assert.equal(await requestBackgroundJobStart("claude-worker-5-1", { dir, now: NOW, pidAlive: alive }), "jetzt");
  await fs.access(path.join(dir, "claude-worker-5-1.jetzt"));
  const [again] = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.equal(again.startRequested, true);
  assert.equal(again.canStart, false);
  await assert.rejects(requestBackgroundJobStart("claude-worker-5-1", { dir, now: NOW, pidAlive: alive }), JobActionError);
});

test("a stale wartet_bis (worker went back to work) stays laeuft and cannot be started", async () => {
  await job("claude-worker-5-2", { wartet_bis: "2026-11-15T14:30:00+01:00" });
  const [j] = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.equal(j.status, "laeuft");
  assert.equal(j.canStart, false);
  await assert.rejects(requestBackgroundJobStart("claude-worker-5-2", { dir, now: NOW, pidAlive: alive }), /läuft schon/);
});

test("stopped jobs with a stored task get a .start request, old ones without it are refused", async () => {
  const ended = { ended: "2026-11-15T14:50:00+01:00", exit: 1 };
  await job("claude-worker-6-1", { status: "limit", neustart: true, ...ended });
  await job("claude-worker-6-2", { status: "abgebrochen", ...ended });
  await job("claude-worker-6-3", { status: "fertig", neustart: true, ...ended, exit: 0 });
  const opts = { dir, now: NOW, pidAlive: alive };
  const by = Object.fromEntries((await listBackgroundJobs(opts)).map((j) => [j.unit, j]));
  assert.equal(by["claude-worker-6-1"].canStart, true);
  assert.equal(by["claude-worker-6-2"].canStart, false);
  assert.equal(by["claude-worker-6-3"].canStart, false);
  assert.equal(await requestBackgroundJobStart("claude-worker-6-1", opts), "start");
  await fs.access(path.join(dir, "claude-worker-6-1.start"));
  await assert.rejects(requestBackgroundJobStart("claude-worker-6-2", opts), /Emmy im Chat/);
  await assert.rejects(requestBackgroundJobStart("claude-worker-6-3", opts), /schon fertig/);
  await assert.rejects(requestBackgroundJobStart("../../etc/passwd", opts), /Unbekannte/);
});

test("a job with a successor is gone from the list", async () => {
  await job("claude-worker-7-1", { status: "limit", neustart: true, nachfolger: "claude-worker-7-2", ended: "2026-11-15T14:50:00+01:00" });
  await job("claude-worker-7-2", { status: "laeuft" });
  const jobs = await listBackgroundJobs({ dir, now: NOW, pidAlive: alive });
  assert.deepEqual(jobs.map((j) => j.unit), ["claude-worker-7-2"]);
});

test("finished jobs can be hidden one by one or all at once; running ones never", async () => {
  const ended = { ended: "2026-11-15T14:50:00+01:00", exit: 0 };
  await job("claude-worker-8-1", { status: "fertig", ...ended });
  await job("claude-worker-8-2", { status: "abgebrochen", ...ended, exit: 1 });
  await job("claude-worker-8-3", { status: "fertig", ...ended });
  await job("claude-worker-8-4", {});
  const opts = { dir, now: NOW, pidAlive: alive };
  await hideBackgroundJob("claude-worker-8-1", opts);
  assert.equal((await listBackgroundJobs(opts)).some((j) => j.unit === "claude-worker-8-1"), false);
  await assert.rejects(hideBackgroundJob("claude-worker-8-4", opts), /läuft noch/);
  assert.equal(await hideFinishedBackgroundJobs(opts), 2);
  assert.deepEqual((await listBackgroundJobs(opts)).map((j) => j.unit), ["claude-worker-8-4"]);
  // A hidden marker on a running job (e.g. restarted under the same unit) is ignored.
  await fs.writeFile(path.join(dir, "claude-worker-8-4.ausgeblendet"), "");
  assert.equal((await listBackgroundJobs(opts)).length, 1);
});
