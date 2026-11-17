import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Feeds the "Hintergrund" strip: Claude workers started by
 * scripts/spawn-claude-worker.sh register themselves as
 * data/emmy-jobs/<unit>.json (+ <unit>.progress, one short German line per
 * milestone). This only reads those files — never an LLM call, never a log.
 */

const UNIT_RE = /^claude-worker-[0-9]+-[0-9]+$/;
// .ausgeblendet = Aaron hat den fertigen Job weggeklickt (schreibt das Overlay).
// .start / .jetzt = Neustart- bzw. "sofort probieren"-Anforderung; abgeholt
// von scripts/worker-neustart/ bzw. der Warteschleife im Worker (User aaron).
const FILE_RE = /^(claude-worker-[0-9]+-[0-9]+)\.(json|progress|ausgeblendet|start|jetzt)$/;
const RECENT_MS = 24 * 60 * 60 * 1000;
const PURGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PROGRESS_LINES = 200;

export type BackgroundJobStatus = "laeuft" | "pausiert" | "fertig" | "abgebrochen" | "limit" | "unterbrochen";

export interface BackgroundJob {
  unit: string;
  name: string;
  chat: string;
  started: string;
  ended: string | null;
  status: BackgroundJobStatus;
  exit: number | null;
  progressCount: number;
  lastProgress: string | null;
  /** All progress lines (capped to the most recent ones). */
  progress: string[];
  /** Pausiert: when the worker tries the next subscription again. */
  pausedUntil: string | null;
  /** Aaron can (re)start it from the Overlay right now. */
  canStart: boolean;
  /** A start/"try now" request is already waiting to be picked up. */
  startRequested: boolean;
}

export interface ListOptions {
  dir?: string;
  now?: number;
  /** Test seam; defaults to a /proc lookup. */
  pidAlive?: (pid: number) => boolean;
}

export function defaultJobsDir(): string {
  return path.join(process.cwd(), "data", "emmy-jobs");
}

function defaultPidAlive(pid: number): boolean {
  return existsSync(`/proc/${pid}`);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

const KNOWN: ReadonlySet<string> = new Set(["laeuft", "fertig", "abgebrochen", "limit"]);
const ACTIVE: ReadonlySet<BackgroundJobStatus> = new Set(["laeuft", "pausiert"]);
const RESTARTABLE: ReadonlySet<BackgroundJobStatus> = new Set(["limit", "abgebrochen", "unterbrochen"]);

async function readProgress(dir: string, unit: string): Promise<string[]> {
  try {
    const raw = await readFile(path.join(dir, `${unit}.progress`), "utf8");
    return raw
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .map((l) => l.slice(0, 300));
  } catch {
    return [];
  }
}

/** Deletes registry files older than 14 days. Only ever touches claude-worker-* registry files. */
async function purgeOld(dir: string, names: string[], now: number): Promise<void> {
  for (const name of names) {
    if (!FILE_RE.test(name)) continue;
    try {
      const full = path.join(dir, name);
      const st = await stat(full);
      if (now - st.mtimeMs > PURGE_MS) await unlink(full);
    } catch {
      // Raced with the writer or lacking rights — try again next time.
    }
  }
}

export async function listBackgroundJobs(opts: ListOptions = {}): Promise<BackgroundJob[]> {
  const dir = opts.dir ?? defaultJobsDir();
  const now = opts.now ?? Date.now();
  const pidAlive = opts.pidAlive ?? defaultPidAlive;

  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  await purgeOld(dir, names, now);

  const jobs: BackgroundJob[] = [];
  for (const name of names) {
    const m = /^(claude-worker-[0-9]+-[0-9]+)\.json$/.exec(name);
    if (!m) continue;
    const unit = m[1];
    try {
      const st = await stat(path.join(dir, name));
      if (now - st.mtimeMs > PURGE_MS) continue; // purge may have failed
      const parsed: unknown = JSON.parse(await readFile(path.join(dir, name), "utf8"));
      if (!parsed || typeof parsed !== "object") continue;
      const j = parsed as Record<string, unknown>;
      // The unit inside the file must agree with the file name; never trust it for paths.
      if (str(j.unit) !== unit || !UNIT_RE.test(unit)) continue;
      const started = str(j.started);
      if (!started || Number.isNaN(Date.parse(started))) continue;

      let status: BackgroundJobStatus = KNOWN.has(str(j.status)) ? (str(j.status) as BackgroundJobStatus) : "laeuft";
      const pid = typeof j.pid === "number" && Number.isInteger(j.pid) && j.pid > 0 ? j.pid : null;
      if (status === "laeuft" && pid !== null && !pidAlive(pid)) status = "unterbrochen";

      // Restarted from the Overlay: the successor carries on under the same name.
      if (UNIT_RE.test(str(j.nachfolger))) continue;

      // The worker waits for a free subscription with its process alive; it
      // writes the next attempt as wartet_bis (16.11.2026).
      const wartetBis = str(j.wartet_bis);
      const pausedUntil =
        status === "laeuft" && wartetBis && !Number.isNaN(Date.parse(wartetBis)) && Date.parse(wartetBis) > now - 60_000
          ? wartetBis
          : null;
      if (pausedUntil) status = "pausiert";

      const has = (ext: string) => existsSync(path.join(dir, `${unit}.${ext}`));
      if (!ACTIVE.has(status) && has("ausgeblendet")) continue;
      const startRequested = has("start") || has("jetzt");
      const canStart =
        !startRequested && (status === "pausiert" || (RESTARTABLE.has(status) && j.neustart === true));

      const ended = str(j.ended) && !Number.isNaN(Date.parse(str(j.ended))) ? str(j.ended) : null;
      // Finished jobs drop out 24 h after they ended; a dead one 24 h after its last file write.
      // Pausiert is neither finished nor dead — the process is alive and waiting, so it stays visible.
      if (status !== "laeuft" && status !== "pausiert") {
        const endedMs = ended ? Date.parse(ended) : st.mtimeMs;
        if (now - endedMs > RECENT_MS) continue;
      }

      const progress = (await readProgress(dir, unit)).slice(-MAX_PROGRESS_LINES);
      jobs.push({
        unit,
        name: str(j.name) || unit,
        chat: str(j.chat),
        started,
        ended,
        status,
        exit: typeof j.exit === "number" ? j.exit : null,
        progressCount: progress.length,
        lastProgress: progress.length ? progress[progress.length - 1] : null,
        progress,
        pausedUntil,
        canStart,
        startRequested,
      });
    } catch {
      // Broken or half-written file: skip it, the next poll sees the finished one.
    }
  }
  jobs.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  return jobs;
}

export class JobActionError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function findJob(unit: string, opts: ListOptions): Promise<BackgroundJob> {
  if (!UNIT_RE.test(unit)) throw new JobActionError("Unbekannte Aufgabe.", 400);
  const job = (await listBackgroundJobs(opts)).find((j) => j.unit === unit);
  if (!job) throw new JobActionError("Diese Aufgabe gibt es nicht mehr.", 404);
  return job;
}

/** Hides a finished job from the list (marker file; the job itself stays untouched). */
export async function hideBackgroundJob(unit: string, opts: ListOptions = {}): Promise<void> {
  const dir = opts.dir ?? defaultJobsDir();
  const job = await findJob(unit, opts);
  if (ACTIVE.has(job.status)) throw new JobActionError("Die Aufgabe läuft noch.", 409);
  await writeFile(path.join(dir, `${unit}.ausgeblendet`), "");
}

/** Hides every job that is no longer running. Returns how many were hidden. */
export async function hideFinishedBackgroundJobs(opts: ListOptions = {}): Promise<number> {
  const dir = opts.dir ?? defaultJobsDir();
  let n = 0;
  for (const job of await listBackgroundJobs(opts)) {
    if (ACTIVE.has(job.status)) continue;
    await writeFile(path.join(dir, `${job.unit}.ausgeblendet`), "");
    n++;
  }
  return n;
}

/**
 * Pausiert -> <unit>.jetzt (the waiting worker tries again at once).
 * Ended without finishing -> <unit>.start (scripts/worker-neustart picks it up
 * as user aaron and starts the stored task again). The Overlay only ever
 * creates an empty file named after the unit — it never decides what runs.
 */
export async function requestBackgroundJobStart(unit: string, opts: ListOptions = {}): Promise<"jetzt" | "start"> {
  const dir = opts.dir ?? defaultJobsDir();
  const job = await findJob(unit, opts);
  if (job.startRequested) throw new JobActionError("Der Start ist schon angefordert.", 409);
  if (!job.canStart) {
    if (job.status === "laeuft") throw new JobActionError("Die Aufgabe läuft schon.", 409);
    if (job.status === "fertig") throw new JobActionError("Die Aufgabe ist schon fertig.", 409);
    throw new JobActionError("Diese Aufgabe kann nur Emmy im Chat neu ansetzen.", 409);
  }
  const kind = job.status === "pausiert" ? "jetzt" : "start";
  await writeFile(path.join(dir, `${unit}.${kind}`), "");
  return kind;
}
