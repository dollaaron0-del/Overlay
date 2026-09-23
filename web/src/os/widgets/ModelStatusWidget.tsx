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
  /** General-chat Abo view (server: general-chat-turn.ts / abo-state.ts). */
  abos?: {
    preferred: 1 | 2;
    lastAnswered: { abo: 1 | 2; at: string } | null;
    limitedUntil: { 1: string | null; 2: string | null };
  };
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
}

/** Die beiden Claude-Abos, zwischen denen der Switch umschaltet. */
const ABO_1 = "anthropic/claude-opus-5-5";
const ABO_2 = "claude-cli2/claude-opus-5-5";

/**
 * Sidebar-"Modelle"-Widget: ein einziger, immer sichtbarer Zwei-Positionen-
 * Schalter zwischen den beiden Claude-Abos. Kein Auf-/Zuklappen — Aaron
 * wollte nur den direkten Hin-und-her-Wechsel, ohne Menü-Interaktion davor.
 * Seit 2026-09-22 wählt der Schalter nur, welches Abo ZUERST drankommt; das
 * andere springt bei einem Limit immer ein (vorher schaltete ein Klick das
 * Ausweichen ganz ab). Die Zeile darunter zeigt, welches Abo wirklich
 * zuletzt geantwortet hat und welches bis wann am Limit ist. Doppelklick auf
 * einen der beiden Knöpfe löscht den Override wieder (pickModel(null)) und
 * geht zurück auf Automatisch (Standard + Fallback) — ohne die zusätzliche
 * Menü-Interaktion, die ein dritter sichtbarer Button gewesen wäre.
 * Datenquelle: GET /api/system/models (server/src/system-models.ts).
 */
export function ModelStatusWidget() {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [saving, setSaving] = useState(false);

  const fetchStatus = () =>
    api.get<ModelStatus>("/api/system/models").then(setStatus).catch(() => undefined);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 30_000);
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

  const preferred = status?.abos?.preferred ?? (status?.override === ABO_2 ? 2 : 1);
  const isAbo2 = preferred === 2;
  const answered = status?.abos?.lastAnswered?.abo ?? null;
  const limits = status?.abos?.limitedUntil;
  const limitedParts = ([1, 2] as const)
    .filter((abo) => limits?.[abo])
    .map((abo) => `Abo ${abo} am Limit bis ${clock(limits![abo]!)}`);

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
      <div
        className="emmy2-model-toggle"
        role="radiogroup"
        aria-label="Welches Claude-Abo zuerst drankommt"
        title="Dieses Abo kommt zuerst dran — ist es am Limit, springt das andere automatisch ein. Doppelklick: zurück auf Automatisch (Standard + Fallback)."
      >
        <span className={`emmy2-model-toggle-thumb${isAbo2 ? " right" : ""}`} />
        <button
          type="button"
          className="emmy2-model-toggle-opt"
          role="radio"
          aria-checked={!isAbo2}
          disabled={saving || !status}
          onClick={() => void pickModel(ABO_1)}
          onDoubleClick={() => void pickModel(null)}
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
          onDoubleClick={() => void pickModel(null)}
        >
          2
        </button>
      </div>
      {(answered || limitedParts.length > 0) && (
        <div className="emmy2-model-status">
          {answered ? <span>Antwortet: Abo {answered}</span> : null}
          {limitedParts.map((part) => (
            <span key={part} className="emmy2-model-limit">
              {part}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
