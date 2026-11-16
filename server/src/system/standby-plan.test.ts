import { test } from "node:test";
import assert from "node:assert/strict";
import { nextWake, sanitizePlan, validatePlanInput, type StandbyPlan } from "./standby-plan.js";

// Same cases as scripts/standby/test_weckplan.py in Emmy's workspace: the
// Overlay previews the wake-up, the script sets the real alarm, so both must
// compute the same answer.

type Ex = [von: string, bis: string, wecken: string | null, notiz?: string];

function plan(standard = "07:00", ...ex: Ex[]): StandbyPlan {
  return sanitizePlan({
    standard,
    ausnahmen: ex.map(([von, bis, wecken, notiz]) => ({ von, bis, wecken, notiz: notiz ?? "" })),
  });
}

function at(s: string): Date {
  const [d, t] = s.split(" ");
  const [y, mo, da] = d.split("-").map(Number);
  const [h, mi] = t.split(":").map(Number);
  return new Date(y, mo - 1, da, h, mi);
}

function n(p: StandbyPlan, now: string): [string, string, number] {
  const r = nextWake(p, at(now));
  return [`${r.datum} ${r.zeit}`, r.grund, r.uebersprungen];
}

test("standard: evening and after midnight", () => {
  assert.deepEqual(n(plan(), "2026-11-16 22:30"), ["2026-11-17 07:00", "Standard", 0]);
  assert.deepEqual(n(plan(), "2026-11-17 00:30"), ["2026-11-17 07:00", "Standard", 0]);
});

test("a wake time less than 5 minutes away no longer counts", () => {
  assert.equal(n(plan(), "2026-11-17 06:57")[0], "2026-11-18 07:00");
});

test("exception with a different time", () => {
  const p = plan("07:00", ["2026-11-17", "2026-11-21", "09:30", "keine Uni"]);
  assert.deepEqual(n(p, "2026-11-16 22:30"), ["2026-11-17 09:30", "Ausnahme: keine Uni", 0]);
  assert.deepEqual(n(p, "2026-11-21 23:00"), ["2026-11-22 07:00", "Standard", 0]);
});

test("nicht wecken sleeps through to the first morning after", () => {
  const p = plan("07:00", ["2026-11-21", "2026-11-23", null, "Eltern"]);
  assert.deepEqual(n(p, "2026-11-20 22:30"), ["2026-11-24 07:00", "Standard", 3]);
  assert.deepEqual(n(p, "2026-11-21 12:00"), ["2026-11-24 07:00", "Standard", 3]);
});

test("nicht wecken followed by another exception", () => {
  const p = plan("07:00", ["2026-11-21", "2026-11-22", null], ["2026-11-23", "2026-11-23", "10:00"]);
  assert.deepEqual(n(p, "2026-11-20 23:00"), ["2026-11-23 10:00", "Ausnahme", 2]);
});

test("overlap: the one added last wins", () => {
  const p = plan("07:00", ["2026-11-17", "2026-11-21", "09:30"], ["2026-11-18", "2026-11-18", "06:00"]);
  assert.equal(n(p, "2026-11-17 23:00")[0], "2026-11-18 06:00");
  assert.equal(n(p, "2026-11-18 23:00")[0], "2026-11-19 09:30");
});

test("cap at 28 days", () => {
  const p = plan("08:00", ["2026-11-17", "2027-03-01", null]);
  assert.deepEqual(n(p, "2026-11-16 22:30"), ["2026-12-14 08:00", "Obergrenze 28 Tage", 28]);
});

test("sanitize drops garbage", () => {
  const p = sanitizePlan({
    standard: "25:00",
    ausnahmen: [
      { von: "2026-11-20", bis: "2026-11-19", wecken: "08:00" },
      { von: "x", bis: "2026-11-19", wecken: "08:00" },
      { von: "2026-02-31", bis: "2026-03-01", wecken: "08:00" },
      { von: "2026-11-19", bis: "2026-11-19", wecken: "8 Uhr; rm -rf /" },
      "quatsch",
      { von: "2026-11-19", bis: "2026-11-19", wecken: null, notiz: "ok\n$(reboot)" + "x".repeat(200) },
    ],
  });
  assert.equal(p.standard, "07:00");
  assert.equal(p.ausnahmen.length, 1);
  assert.equal(p.ausnahmen[0].notiz.length, 80);
  assert.ok(!p.ausnahmen[0].notiz.includes("\n"));
});

test("validatePlanInput rejects instead of dropping", () => {
  assert.equal(validatePlanInput({ standard: "07:00", ausnahmen: [] }), null);
  assert.equal(
    validatePlanInput({ standard: "07:00", ausnahmen: [{ von: "2026-11-17", bis: "2026-11-18", wecken: null }] }),
    null,
  );
  assert.ok(validatePlanInput({ standard: "7", ausnahmen: [] }));
  assert.ok(validatePlanInput({ standard: "07:00", ausnahmen: [{ von: "2026-11-19", bis: "2026-11-18", wecken: null }] }));
  assert.ok(validatePlanInput({ standard: "07:00", ausnahmen: [{ von: "2026-11-18", bis: "2026-11-18", wecken: "9" }] }));
});
