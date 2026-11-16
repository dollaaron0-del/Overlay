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
  status: "laeuft" | "pausiert" | "fertig" | "abgebrochen" | "limit" | "unterbrochen";
  exit: number | null;
  progressCount: number;
  lastProgress: string | null;
  progress: string[];
  pausedUntil: string | null;
  canStart: boolean;
  startRequested: boolean;
}

const POLL_MS = 30_000;
// Buttons answer with the fresh list; the hook picks it up through this event
// so the sidebar updates at once instead of on the next poll.
const JOBS_EVENT = "emmy-background-jobs";

function publishJobs(list: BackgroundJob[]): void {
  window.dispatchEvent(new CustomEvent<BackgroundJob[]>(JOBS_EVENT, { detail: list }));
}

const ACTIVE = new Set<BackgroundJob["status"]>(["laeuft", "pausiert"]);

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
    const onPush = (e: Event) => {
      const list = (e as CustomEvent<BackgroundJob[]>).detail;
      if (!cancelled && Array.isArray(list)) setJobs(list);
    };
    load();
    const interval = setInterval(load, POLL_MS);
    document.addEventListener("visibilitychange", load);
    window.addEventListener(JOBS_EVENT, onPush);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener("visibilitychange", load);
      window.removeEventListener(JOBS_EVENT, onPush);
    };
  }, []);
  return jobs;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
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
  if (job.startRequested) return { text: "Start angefordert …", tone: "run" };
  switch (job.status) {
    case "pausiert":
      return {
        text: job.pausedUntil ? `pausiert, nächster Versuch ${clock(job.pausedUntil)}` : "pausiert",
        tone: "warn",
      };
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

function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : "";
  return msg && msg.length < 140 ? msg : "Das hat nicht geklappt.";
}

/** Sidebar section; renders nothing when there is no job to show. */
export function BackgroundSection({ jobs }: { jobs: BackgroundJob[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ unit: string; text: string } | null>(null);
  if (jobs.length === 0) return null;
  const now = Date.now();
  const finished = jobs.filter((j) => !ACTIVE.has(j.status));

  const act = async (unit: string, path: string) => {
    setBusy(unit);
    setError(null);
    try {
      publishJobs(await api.post<BackgroundJob[]>(path));
    } catch (err) {
      setError({ unit, text: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="emmy2-sidebar-section">
      <h4>
        Hintergrund
        {finished.length > 1 && (
          <button
            type="button"
            className="emmy2-bg-headbtn"
            disabled={busy !== null}
            onClick={() => void act("*", "/api/emmy/jobs/hide-finished")}
            title="Alle erledigten Aufgaben aus der Liste nehmen"
          >
            Erledigte ausblenden
          </button>
        )}
      </h4>
      {error?.unit === "*" && <div className="emmy2-bg-error">{error.text}</div>}
      {jobs.map((j) => {
        const d = describeJob(j, now);
        const expanded = open === j.unit;
        const isBusy = busy === j.unit;
        const canHide = !ACTIVE.has(j.status);
        const startLabel = j.status === "pausiert" ? "Jetzt versuchen" : "Neu starten";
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
            {(expanded || j.canStart) && (j.canStart || canHide) && (
              <div className="emmy2-bg-actions">
                {j.canStart && (
                  <button
                    type="button"
                    className="emmy2-bg-btn is-primary"
                    disabled={isBusy}
                    onClick={() => void act(j.unit, `/api/emmy/jobs/${j.unit}/start`)}
                    title={
                      j.status === "pausiert"
                        ? "Nicht bis zum nächsten Versuch warten, sondern sofort ein freies Abo probieren"
                        : "Den Auftrag noch einmal starten; er macht beim vorhandenen Stand weiter"
                    }
                  >
                    {isBusy ? "…" : startLabel}
                  </button>
                )}
                {canHide && expanded && (
                  <button
                    type="button"
                    className="emmy2-bg-btn"
                    disabled={isBusy}
                    onClick={() => void act(j.unit, `/api/emmy/jobs/${j.unit}/hide`)}
                  >
                    Ausblenden
                  </button>
                )}
              </div>
            )}
            {error?.unit === j.unit && <div className="emmy2-bg-error">{error.text}</div>}
          </div>
        );
      })}
    </section>
  );
}

/** Quiet line above the input: running jobs that belong to this chat. */
export function BackgroundChatLine({ jobs, chatId }: { jobs: BackgroundJob[]; chatId: string | null }) {
  if (!chatId) return null;
  const mine = jobs.filter((j) => ACTIVE.has(j.status) && j.chat === chatId);
  if (mine.length === 0) return null;
  return (
    <div className="emmy2-bg-line" role="status">
      {mine.map((j) => (
        <span key={j.unit}>
          <span className="emmy2-pulse-dot" aria-hidden="true" />{" "}
          {j.status === "pausiert"
            ? `Hintergrund-Aufgabe pausiert (wartet auf ein freies Abo): ${j.name}`
            : `Emmy baut im Hintergrund: ${j.name}${j.lastProgress ? ` – ${j.lastProgress}` : ""}`}
        </span>
      ))}
    </div>
  );
}
