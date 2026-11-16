import { useEffect, useState } from "react";
import { api, ApiError } from "../api/client";

// Weckplan im Mond-Knopf: Standard-Weckzeit + Ausnahmen für Zeiträume. Alles
// hier wird gespeichert und gilt auch für den automatischen Nacht-Standby —
// vorher stand im Panel nur eine Uhrzeit, die allein für den Knopfdruck galt,
// während die Automatik fest um 07:00 weckte. Server-Seite und Rechenregel:
// server/src/system/standby-plan.ts.

type StandbyException = {
  id?: string;
  von: string;
  bis: string;
  wecken: string | null;
  notiz: string;
};

type StandbyPlan = { standard: string; ausnahmen: StandbyException[] };
type NextWake = { datum: string; zeit: string; grund: string; uebersprungen: number };
type PlanResponse = { plan: StandbyPlan; next: NextWake };

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAYS = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];

function parseDay(iso: string): Date {
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function tomorrow(): string {
  const d = new Date();
  return isoDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1));
}

/** "Di 17.11." */
function fmtDay(iso: string): string {
  const d = parseDay(iso);
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()}.${d.getMonth() + 1}.`;
}

/** "Di 17.11." for one day, "Mo 17.11. – Fr 21.11." for a range. */
function fmtRange(von: string, bis: string): string {
  return von === bis ? fmtDay(von) : `${fmtDay(von)} – ${fmtDay(bis)}`;
}

export function StandbyPanel() {
  const [plan, setPlan] = useState<StandbyPlan | null>(null);
  const [next, setNext] = useState<NextWake | null>(null);
  const [standardInput, setStandardInput] = useState("07:00");
  const [msg, setMsg] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [triggering, setTriggering] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [von, setVon] = useState(tomorrow);
  const [bis, setBis] = useState(tomorrow);
  const [noWake, setNoWake] = useState(false);
  const [wecken, setWecken] = useState("09:00");
  const [notiz, setNotiz] = useState("");

  const apply = (r: PlanResponse) => {
    setPlan(r.plan);
    setNext(r.next);
    setStandardInput(r.plan.standard);
  };

  useEffect(() => {
    api
      .get<PlanResponse>("/api/system/standby/plan")
      .then(apply)
      .catch((err) => setMsg(err instanceof ApiError ? err.message : "Weckplan konnte nicht geladen werden."));
  }, []);

  const save = async (nextPlan: StandbyPlan): Promise<boolean> => {
    setSaving(true);
    setMsg(null);
    try {
      apply(await api.put<PlanResponse>("/api/system/standby/plan", nextPlan));
      return true;
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : "Weckplan konnte nicht gespeichert werden.");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const onStandardChange = (value: string) => {
    setStandardInput(value);
    if (plan && TIME_RE.test(value) && value !== plan.standard) {
      void save({ ...plan, standard: value });
    }
  };

  const formValid =
    DATE_RE.test(von) && DATE_RE.test(bis) && bis >= von && (noWake || TIME_RE.test(wecken));

  const addException = async () => {
    if (!plan || !formValid) return;
    const ok = await save({
      ...plan,
      ausnahmen: [...plan.ausnahmen, { von, bis, wecken: noWake ? null : wecken, notiz: notiz.trim() }],
    });
    if (ok) {
      setFormOpen(false);
      setNotiz("");
      setNoWake(false);
    }
  };

  const removeException = (id: string | undefined) => {
    if (!plan) return;
    void save({ ...plan, ausnahmen: plan.ausnahmen.filter((a) => a.id !== id) });
  };

  const trigger = async () => {
    setTriggering(true);
    setMsg(null);
    try {
      await api.post("/api/system/standby", { plan: true });
      setMsg(
        next
          ? `Server holt Wartung nach und geht dann in Standby bis ${fmtDay(next.datum)} ${next.zeit}.`
          : "Server holt Wartung nach und geht dann in Standby.",
      );
    } catch (err) {
      setMsg(err instanceof ApiError ? err.message : "Standby konnte nicht ausgelöst werden.");
    } finally {
      setTriggering(false);
    }
  };

  const nextLabel = next ? `${fmtDay(next.datum)} ${next.zeit}` : "…";

  return (
    <section className="emmy2-sidebar-section emmy2-standby-panel">
      <h4>Standby &amp; Wecken</h4>

      <p className="emmy2-standby-next">
        Nächstes Aufwachen: <strong>{nextLabel}</strong>
        {next && next.grund !== "Standard" && <span> ({next.grund})</span>}
        {next && next.uebersprungen > 0 && (
          <span>
            {" "}
            – {next.uebersprungen} Morgen ohne Wecken davor
          </span>
        )}
      </p>
      <p className="emmy2-standby-hint">
        Gilt für den automatischen Nacht-Standby und für den Knopf unten.
      </p>

      <label className="emmy2-standby-row">
        <span>Standard-Weckzeit</span>
        <input
          type="time"
          value={standardInput}
          onChange={(e) => onStandardChange(e.target.value)}
          disabled={!plan || saving}
        />
      </label>

      <div className="emmy2-standby-sub">Ausnahmen</div>
      {plan && plan.ausnahmen.length === 0 && <p className="emmy2-standby-hint">Keine.</p>}
      {plan && plan.ausnahmen.length > 0 && (
        <ul className="emmy2-standby-list">
          {plan.ausnahmen.map((a) => (
            <li key={a.id ?? `${a.von}-${a.bis}-${a.wecken}`}>
              <span className="emmy2-standby-ex">
                <span>{fmtRange(a.von, a.bis)}</span>
                <span className="emmy2-standby-ex-what">
                  {a.wecken ?? "nicht wecken"}
                  {a.notiz ? ` · ${a.notiz}` : ""}
                </span>
              </span>
              <button
                type="button"
                className="emmy2-standby-del"
                onClick={() => removeException(a.id)}
                disabled={saving}
                title="Ausnahme löschen"
                aria-label="Ausnahme löschen"
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      )}

      {!formOpen && (
        <button type="button" className="emmy2-standby-add" onClick={() => setFormOpen(true)} disabled={!plan}>
          + Ausnahme
        </button>
      )}
      {formOpen && (
        <div className="emmy2-standby-form">
          <label className="emmy2-standby-row">
            <span>Morgen von</span>
            <input
              type="date"
              value={von}
              onChange={(e) => {
                setVon(e.target.value);
                if (e.target.value > bis) setBis(e.target.value);
              }}
            />
          </label>
          <label className="emmy2-standby-row">
            <span>bis einschl.</span>
            <input type="date" value={bis} min={von} onChange={(e) => setBis(e.target.value)} />
          </label>
          <label className="emmy2-standby-row">
            <span>Wecken um</span>
            <input type="time" value={wecken} onChange={(e) => setWecken(e.target.value)} disabled={noWake} />
          </label>
          <label className="emmy2-standby-check">
            <input type="checkbox" checked={noWake} onChange={(e) => setNoWake(e.target.checked)} />
            <span>Gar nicht wecken (durchschlafen)</span>
          </label>
          {noWake && (
            <p className="emmy2-standby-hint">
              Der Server ist dann die ganze Zeit aus der Ferne nicht erreichbar – auch Emmy, WhatsApp
              und der Aktien-Bot nicht. Früher wecken geht nur am Gerät mit dem Power-Knopf.
            </p>
          )}
          <input
            type="text"
            className="emmy2-standby-note"
            placeholder="Notiz (z. B. keine Uni)"
            value={notiz}
            maxLength={80}
            onChange={(e) => setNotiz(e.target.value)}
          />
          <div className="emmy2-standby-form-actions">
            <button type="button" className="emmy2-standby-add" onClick={() => setFormOpen(false)}>
              Abbrechen
            </button>
            <button
              type="button"
              className="emmy2-standby-add is-primary"
              onClick={addException}
              disabled={!formValid || saving}
            >
              Speichern
            </button>
          </div>
        </div>
      )}

      <button type="button" className="emmy2-standby-go" onClick={trigger} disabled={triggering || !next}>
        {triggering ? "…" : `Jetzt in Standby bis ${nextLabel}`}
      </button>
      {msg && <p className="emmy2-standby-msg">{msg}</p>}
    </section>
  );
}
