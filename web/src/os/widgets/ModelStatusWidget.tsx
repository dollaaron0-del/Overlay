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

/** Die beiden Claude-Abos, zwischen denen der Switch umschaltet. */
const ABO_1 = "anthropic/claude-sonnet-5";
const ABO_2 = "claude-cli2/claude-sonnet-5";

/**
 * Sidebar-"Modelle"-Widget: ein einziger, immer sichtbarer Zwei-Positionen-
 * Schalter zwischen den beiden Claude-Abos. Kein Auf-/Zuklappen, kein
 * "Automatisch"-Modus mehr in der UI — Aaron wollte nur den direkten
 * Hin-und-her-Wechsel, ohne Menü-Interaktion davor.
 * Datenquelle: GET /api/system/models (server/src/system-models.ts).
 */
export function ModelStatusWidget() {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [saving, setSaving] = useState(false);

  const fetchStatus = () =>
    api.get<ModelStatus>("/api/system/models").then(setStatus).catch(() => undefined);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 60_000);
    return () => clearInterval(interval);
  }, []);

  const pickModel = async (model: string) => {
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

  const activeModel = status?.override ?? status?.lastAnswered?.model ?? ABO_1;
  const isAbo2 = activeModel === ABO_2;

  return (
    <div className="os-widget emmy2-model-widget">
      <div className="emmy2-model-toggle-row">
        <span className="emmy2-model-toggle-label">Abo</span>
        {status?.claudeLimited ? (
          <span
            className="emmy2-model-limit-dot"
            title={`Claude am Limit seit ${new Date(status.claudeLimited.since).toLocaleString("de-DE")}${
              status.claudeLimited.resetHint ? ` · wieder ab ${status.claudeLimited.resetHint}` : ""
            }`}
          />
        ) : null}
      </div>
      <div className="emmy2-model-toggle" role="radiogroup" aria-label="Claude-Abo wählen">
        <span className={`emmy2-model-toggle-thumb${isAbo2 ? " right" : ""}`} />
        <button
          type="button"
          className="emmy2-model-toggle-opt"
          role="radio"
          aria-checked={!isAbo2}
          disabled={saving || !status}
          onClick={() => void pickModel(ABO_1)}
        >
          1
        </button>
        <button
          type="button"
          className="emmy2-model-toggle-opt"
          role="radio"
          aria-checked={isAbo2}
          disabled={saving || !status}
          onClick={() => void pickModel(ABO_2)}
        >
          2
        </button>
      </div>
    </div>
  );
}
