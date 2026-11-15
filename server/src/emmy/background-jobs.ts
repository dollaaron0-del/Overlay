import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

/**
 * Feeds the "Hintergrund" strip: Claude workers started by
 * scripts/spawn-claude-worker.sh register themselves as
 * data/emmy-jobs/<unit>.json (+ <unit>.progress, one short German line per
 * milestone). This only reads those files — never an LLM call, never a log.
 */

const UNIT_RE = /^claude-worker-[0-9]+-[0-9]+$/;
const FILE_RE = /^(claude-worker-[0-9]+-[0-9]+)\.(json|progress)$/;
const RECENT_MS = 24 * 60 * 60 * 1000;
const PURGE_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PROGRESS_LINES = 200;

export type BackgroundJobStatus = "laeuft" | "fertig" | "abgebrochen" | "limit" | "unterbrochen";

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

/** Deletes registry files older than 14 days. Only ever touches claude-worker-* json/progress. */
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

      const ended = str(j.ended) && !Number.isNaN(Date.parse(str(j.ended))) ? str(j.ended) : null;
      // Finished jobs drop out 24 h after they ended; a dead one 24 h after its last file write.
      if (status !== "laeuft") {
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
      });
    } catch {
      // Broken or half-written file: skip it, the next poll sees the finished one.
    }
  }
  jobs.sort((a, b) => Date.parse(b.started) - Date.parse(a.started));
  return jobs;
}
