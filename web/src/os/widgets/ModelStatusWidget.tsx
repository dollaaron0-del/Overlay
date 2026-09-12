import { useEffect, useState } from "react";
import { api } from "../../api/client";

interface ModelLane {
  key: "default" | "recurring" | "research";
  label: string;
  model: string | null;
  fallback: string | null;
}

interface ModelStatus {
  lanes: ModelLane[];
  lastAnswered: { model: string; at: string; ageSeconds: number } | null;
  /** Both Claude accounts rate-limited right now; chat is on Gemini. null when fine. */
  claudeLimited: { since: string; resetHint: string | null } | null;
  instance: {
    name: string;
    claudeAccounts: number;
    geminiKeys: number;
    generatedAt: string;
    ageSeconds: number;
    stale: boolean;
  } | null;
  /** Manueller Modell-Override für den normalen Chat (Roadmap 5). null = automatisch. */
  override: string | null;
  pickable: string[];
}

/** "anthropic/claude-sonnet-5" -> "Claude Sonnet 5"; "google/gemini-3.1-flash" -> "Gemini 3.1 Flash". */
function prettyModel(id: string | null): string {
  if (!id) return "—";
  const bare = id.includes("/") ? id.slice(id.indexOf("/") + 1) : id;
  return bare
    .replace(/^claude-/, "Claude ")
    .replace(/^gemini-/, "Gemini ")
    .replace(/^gpt-/, "GPT-")
    .replace(/-/g, " ")
    .replace(/\b(\w)/g, (m) => m.toUpperCase())
    .replace(/\bAi\b/, "AI");
}

function relAge(seconds: number): string {
  if (seconds < 90) return "gerade eben";
  if (seconds < 3600) return `vor ${Math.round(seconds / 60)} min`;
  return `vor ${Math.round(seconds / 3600)} h`;
}

/**
 * Sidebar-"Modelle"-Widget: welches Modell in welcher Emmy-Spur läuft
 * (Standard-Chat / wiederkehrende Checks / tiefe Recherche) plus eine
 * knappe, secret-freie Konten-Übersicht der Emmy-Instanz. Datenquelle:
 * GET /api/system/models (server/src/system-models.ts).
 *
 * Anders als SystemStatsWidget (dort ist ein Teil immer sichtbar) ist das
 * hier im Alltag selten wichtig genug, um dauerhaft Platz in der Sidebar zu
 * beanspruchen — komplett eingeklappt per Default, nur die Überschrift ist
 * sichtbar, Inhalt erst nach Klick.
 */
export function ModelStatusWidget() {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [saving, setSaving] = useState(false);

  const fetchStatus = () =>
    api.get<ModelStatus>("/api/system/models").then(setStatus).catch(() => undefined);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 60_000);
    return () => clearInterval(interval);
  }, []);

  const pickModel = async (model: string | null) => {
    setSaving(true);
    try {
      await api.post("/api/system/model-override", { model });
      await fetchStatus();
    } catch {
      /* ignore — widget stays on last known state */
    } finally {
      setSaving(false);
    }
  };

  return (
    // Reuses .system-stats-widget's collapsible-header CSS (accent bar,
    // uppercase label, caret) — same interaction pattern as SystemStatsWidget,
    // just fully collapsed instead of partially.
    <div className="os-widget system-stats-widget emmy2-model-widget">
      <button
        type="button"
        className="system-stats-head"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        title={expanded ? "Details ausblenden" : "Modell-Zuordnung einblenden"}
      >
        <span>Modelle</span>
        {status?.claudeLimited ? (
          <span
            className="emmy2-model-limit"
            title={`Claude am Limit seit ${new Date(status.claudeLimited.since).toLocaleString("de-DE")}${
              status.claudeLimited.resetHint ? ` · wieder ab ${status.claudeLimited.resetHint}` : ""
            }`}
          >
            🔴 Claude am Limit
          </span>
        ) : status?.lastAnswered ? (
          <span
            className="emmy2-model-head-current"
            title={`Modell der letzten Emmy-Antwort im Overlay-Chat · ${relAge(
              status.lastAnswered.ageSeconds,
            )}`}
          >
            {prettyModel(status.lastAnswered.model)}
          </span>
        ) : null}
        <span className={`system-stats-caret${expanded ? " open" : ""}`} aria-hidden="true">
          ▾
        </span>
      </button>

      {expanded && !status && <p className="empty-hint">lädt…</p>}

      {expanded && status && (
        <>
          <div className="emmy2-model-picker">
            <label htmlFor="emmy2-model-select">Chat-Modell</label>
            <select
              id="emmy2-model-select"
              value={status.override ?? ""}
              disabled={saving}
              onChange={(e) => void pickModel(e.target.value === "" ? null : e.target.value)}
            >
              <option value="">Automatisch (Standard + Fallback)</option>
              {status.pickable.map((m) => (
                <option key={m} value={m}>
                  {prettyModel(m)}
                </option>
              ))}
            </select>
            {status.override ? (
              <span className="emmy2-model-muted">fest gewählt — kein Auto-Fallback</span>
            ) : null}
          </div>
          {status.lastAnswered ? (
            <div className="emmy2-model-row">
              <span className="emmy2-model-key">Zuletzt geantwortet</span>
              <span className="emmy2-model-val">
                {prettyModel(status.lastAnswered.model)}
                <span className="emmy2-model-muted"> · {relAge(status.lastAnswered.ageSeconds)}</span>
              </span>
            </div>
          ) : null}
          {status.lanes.map((lane) => (
            <div key={lane.key} className="emmy2-model-row">
              <span className="emmy2-model-key">{lane.label}</span>
              <span className="emmy2-model-val">
                {prettyModel(lane.model)}
                {lane.fallback ? (
                  <span className="emmy2-model-muted"> · Fallback {prettyModel(lane.fallback)}</span>
                ) : null}
              </span>
            </div>
          ))}
          {status.instance ? (
            <div className="emmy2-model-foot">
              {status.instance.claudeAccounts} Claude-Konto{status.instance.claudeAccounts === 1 ? "" : "s"} ·{" "}
              {status.instance.geminiKeys} Gemini-Key{status.instance.geminiKeys === 1 ? "" : "s"}
              {status.instance.stale ? (
                <span className="emmy2-model-stale"> · Stand veraltet</span>
              ) : (
                <span className="emmy2-model-muted"> · {relAge(status.instance.ageSeconds)}</span>
              )}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
