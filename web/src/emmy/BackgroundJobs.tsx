import { useEffect, useState } from "react";
import { api } from "../api/client";

// "Hintergrund": Claude workers started by spawn-claude-worker.sh. The server
// only reads their registry files (GET /api/emmy/jobs) — no LLM call anywhere
// on this path, so polling is cheap, but still only while the tab is visible.

export interface BackgroundJob {
  unit: string;
  name: string;
  chat: string;
  started: string;
  ended: string | null;
  status: "laeuft" | "fertig" | "abgebrochen" | "limit" | "unterbrochen";
  exit: number | null;
  progressCount: number;
  lastProgress: string | null;
  progress: string[];
}

const POLL_MS = 30_000;

export function useBackgroundJobs(): BackgroundJob[] {
  const [jobs, setJobs] = useState<BackgroundJob[]>([]);
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      if (document.visibilityState !== "visible") return;
      api
        .get<BackgroundJob[]>("/api/emmy/jobs")
        .then((list) => {
          if (!cancelled && Array.isArray(list)) setJobs(list);
        })
        .catch(() => undefined);
    };
    load();
    const interval = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return jobs;
}

function minutes(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return "weniger als 1 Min.";
  if (m < 60) return `${m} Min.`;
  return `${Math.floor(m / 60)} Std. ${m % 60} Min.`;
}

export function describeJob(job: BackgroundJob, now: number): { text: string; tone: "run" | "ok" | "warn" | "bad" } {
  const since = minutes(now - Date.parse(job.started));
  const endedAgo = minutes(now - Date.parse(job.ended ?? job.started));
  switch (job.status) {
    case "laeuft":
      return { text: `läuft seit ${since}`, tone: "run" };
    case "fertig":
      return { text: `fertig vor ${endedAgo}`, tone: "ok" };
    case "abgebrochen":
      return { text: `abgebrochen vor ${endedAgo}`, tone: "bad" };
    case "limit":
      return { text: `Abo-Limit erreicht vor ${endedAgo}`, tone: "warn" };
    case "unterbrochen":
      return { text: "unterbrochen (z. B. durch Neustart)", tone: "bad" };
  }
}

/** Sidebar section; renders nothing when there is no job to show. */
export function BackgroundSection({ jobs }: { jobs: BackgroundJob[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (jobs.length === 0) return null;
  const now = Date.now();
  return (
    <section className="emmy2-sidebar-section">
      <h4>Hintergrund</h4>
      {jobs.map((j) => {
        const d = describeJob(j, now);
        const expanded = open === j.unit;
        return (
          <div key={j.unit} className="emmy2-bg-job">
            <button
              type="button"
              className="emmy2-task-row"
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : j.unit)}
            >
              <span className="emmy2-task-row-head">
                <span className="emmy2-task-row-title">{j.name}</span>
                <span className={`emmy2-bg-state emmy2-bg-${d.tone}`}>{d.text}</span>
              </span>
              {j.lastProgress && <span className="emmy2-task-row-progress">{j.lastProgress}</span>}
            </button>
            {expanded && (
              <ol className="emmy2-bg-steps">
                {j.progress.length === 0 && <li className="empty-hint">Noch keine Fortschrittsmeldung.</li>}
                {j.progress.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
    </section>
  );
}

/** Quiet line above the input: running jobs that belong to this chat. */
export function BackgroundChatLine({ jobs, chatId }: { jobs: BackgroundJob[]; chatId: string | null }) {
  if (!chatId) return null;
  const mine = jobs.filter((j) => j.status === "laeuft" && j.chat === chatId);
  if (mine.length === 0) return null;
  return (
    <div className="emmy2-bg-line" role="status">
      {mine.map((j) => (
        <span key={j.unit}>
          <span className="emmy2-pulse-dot" aria-hidden="true" /> Emmy baut im Hintergrund: {j.name}
          {j.lastProgress ? ` – ${j.lastProgress}` : ""}
        </span>
      ))}
    </div>
  );
}
