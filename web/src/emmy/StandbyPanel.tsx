import { useEffect, useState } from "react";
import { api, ApiError } from "../api/client";

// Mond-Knopf, bewusst schlicht (Aaron 16.11.): eine Uhrzeit = wann der Server
// jeden Morgen aufwacht (gilt auch für den automatischen Nacht-Standby), dazu
// ein Knopf "Jetzt herunterfahren" — Server holt Wartung nach und schläft bis
// zu dieser Uhrzeit. Ausnahmen für Zeiträume kann der Plan weiterhin
// (server/src/system/standby-plan.ts, scripts/standby/weckplan.py); im Panel
// erscheinen sie nur als Hinweis, wenn Emmy eine gesetzt hat.

type StandbyException = {
  id?: string;
  von: string;
  bis: string;
  wecken: string | null;
  notiz: string;
};

type StandbyPlan = { standard: string; ausnahmen: StandbyException[] };
type NextWake = { datum: string; zeit: string; grund: string; uebersprungen: number; ausnahmeId: string | null };
type PlanResponse = { plan: StandbyPlan; next: NextWake };

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];

/** "Di 17.11." */
function fmtDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return `${WEEKDAYS[date.getDay()]} ${date.getDate()}.${date.getMonth() + 1}.`;
}

export function StandbyPanel() {
  const [plan, setPlan] = useState<StandbyPlan | null>(null);
  const [next, setNext] = useState<NextWake | null>(null);
  const [timeInput, setTimeInput] = useState("07:00");
  const [msg, setMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);

  const apply = (r: PlanResponse) => {
    setPlan(r.plan);
    setNext(r.next);
    setTimeInput(r.plan.standard);
  };

  useEffect(() => {
    api
      .get<PlanResponse>("/api/system/standby/plan")
      .then(apply)
      .catch((err) => setMsg(err instanceof ApiError ? err.message : "Weckzeit konnte nicht geladen werden."));
  }, []);

  const save = async (nextPlan: StandbyPlan) => {
    setSaving(true);
    setMsg(null);
    try {
      apply(await api.put<PlanResponse>("/api/system/standby/plan", nextPlan));
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : "Weckzeit konnte nicht gespeichert werden.");
    } finally {
      setSaving(false);
    }
  };

  const onTimeChange = (value: string) => {
    setTimeInput(value);
    if (plan && TIME_RE.test(value) && value !== plan.standard) {
      void save({ ...plan, standard: value });
    }
  };

  const trigger = async () => {
    setTriggering(true);
    setMsg(null);
    try {
      await api.post("/api/system/standby", { plan: true });
      setMsg(
        next
          ? `Server erledigt noch seine Aufgaben und schläft dann bis ${fmtDay(next.datum)} ${next.zeit}.`
          : "Server erledigt noch seine Aufgaben und fährt dann herunter.",
      );
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : "Herunterfahren konnte nicht ausgelöst werden.");
    } finally {
      setTriggering(false);
    }
  };

  const nextLabel = next ? `${fmtDay(next.datum)} ${next.zeit}` : "…";
  const deviates = !!next && next.grund !== "Standard";

  return (
    <section className="emmy2-sidebar-section emmy2-standby-panel">
      <h4>Standby</h4>

      <label className="emmy2-standby-row">
        <span>Aufwachen um</span>
        <input
          type="time"
          value={timeInput}
          onChange={(e) => onTimeChange(e.target.value)}
          disabled={!plan || saving}
        />
      </label>
      <p className="emmy2-standby-hint">Jeden Morgen, auch nach dem automatischen Standby in der Nacht.</p>

      {deviates && plan && (
        <p className="emmy2-standby-hint">
          Nächstes Mal abweichend: <strong>{nextLabel}</strong> ({next.grund}
          {next.uebersprungen > 0 ? `, ${next.uebersprungen} Morgen ohne Wecken davor` : ""}).{" "}
          {next.ausnahmeId && (
            <button
              type="button"
              className="emmy2-standby-link"
              onClick={() =>
                void save({ ...plan, ausnahmen: plan.ausnahmen.filter((a) => a.id !== next.ausnahmeId) })
              }
              disabled={saving}
            >
              Aufheben
            </button>
          )}
        </p>
      )}

      <button type="button" className="emmy2-standby-go" onClick={trigger} disabled={triggering || !next}>
        {triggering ? "…" : "Jetzt herunterfahren"}
      </button>
      {!msg && next && <p className="emmy2-standby-hint">Wacht {nextLabel} wieder auf.</p>}
      {msg && <p className="emmy2-standby-msg">{msg}</p>}
    </section>
  );
}
