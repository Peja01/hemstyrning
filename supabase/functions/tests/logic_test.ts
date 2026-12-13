// Samma fall som Python-testerna (tests/test_logic.py), för TypeScript-versionen.
import { assert, assertAlmostEquals, assertEquals } from "jsr:@std/assert@1";
import * as L from "../_shared/logic.ts";
import { parseLive, parsePrices, parseSmhi } from "../_shared/sources.ts";

const T: L.Tariff = { measure_minutes: 60, window_start: "06:00", window_end: "22:00", weekdays_only: false,
  months: [11, 12, 1, 2, 3], peaks_per_month: 3, one_peak_per_day: true, price_per_kw: 60, target_kw: 6, main_fuse_a: 20 };
const HP: L.HeatCfg = { offset_param: "47011", min_offset: -3, max_offset: 2, preheat_below_c: 5,
  indoor_temp_param: "40033", min_indoor_c: 20, max_indoor_c: 23, addition_param: "", addition_on_value: 9, addition_off_value: 0 };
const at = (d: number, h: number, mo = 12) => L.fromLocal(2026, mo, d, h, 0);
const dayPrices = (start: Date, v: number[], min = 60): L.PriceSlot[] =>
  v.map((sek, i) => ({ start: new Date(start.getTime() + i * min * 60e3), end: new Date(start.getTime() + (i + 1) * min * 60e3), sek }));
const ch = (name: string, type: "zaptec" | "chargeamps", priority: number, energy: number): L.ChargerCfg =>
  ({ name, type, phases: 3, min_a: 6, max_a: 16, priority, energy_kwh: energy, ready_by: "07:00" });
const hours = (p: L.ChargePlan) => Object.keys(p.kw).sort().map((k) => L.local(new Date(k)).h);
const PR = [2.0, 1.8, 1.5, 1.0, 0.8, 0.3, 0.2, 0.25, 0.4, 0.9, 1.2, 1.5, 2.5];
const st = (name: string, priority: number): L.ChargerState => ({ name, phases: 3, min_a: 6, max_a: 16, priority, wants: true, current_a: 0 });
const step = (o: number): L.HeatStep => ({ start: at(14, 18).toISOString(), offset: o, reason: o < 0 ? "dyrt" : "billigt" });

Deno.test("riktigt elpris-svar (SE2) tolkas", () => {
  const s = parsePrices([{ SEK_per_kWh: 0.96513, time_start: "2026-12-12T00:00:00+01:00", time_end: "2026-12-12T00:15:00+01:00" }]);
  assertEquals(s[0].sek, 0.96513);
  assertEquals(s[0].end.getTime() - s[0].start.getTime(), 15 * 60e3);
});
Deno.test("SMHI snow1g tolkas", () => {
  const w = parseSmhi({ timeSeries: [{ time: "2026-12-12T10:00:00Z", data: { air_temperature: -7.5 } }, { time: "2026-12-12T11:00:00Z", data: { wind_speed: 3 } }] });
  assertEquals(w.length, 1); assertEquals(w[0].temp, -7.5);
});
Deno.test("Pulse tolkas", () => {
  const r = parseLive({ timestamp: "2026-12-12T10:00:02.000+01:00", power: 4200, currentL1: 8.1, currentL2: 5, currentL3: null });
  assertEquals(r.power_w, 4200); assertEquals(r.currents, [8.1, 5, null]);
});
Deno.test("svensk tid, sommar och vinter", () => {
  assertEquals(L.local(at(14, 8)).h, 8);
  assertEquals(L.local(L.fromLocal(2026, 7, 1, 8, 0)).h, 8);
  assertEquals(at(14, 8).toISOString(), "2026-12-14T07:00:00.000Z");
});
Deno.test("effekttiden räknas bara dagtid vintertid", () => {
  assert(L.counts(T, at(14, 8)));
  assert(!L.counts(T, at(14, 23)));
  assert(!L.counts(T, at(14, 8, 6)));
});
Deno.test("månadens toppar och höjt mål", () => {
  const t = { ...T, peaks_per_month: 2 };
  const peaks = L.monthPeaks(t, [{ start: at(14, 8), kwh: 5 }, { start: at(14, 9), kwh: 4 }, { start: at(15, 8), kwh: 7 }, { start: at(15, 2), kwh: 11 }], "2026-12");
  assertEquals(peaks, [7, 5]);                         // en topp per dag, natten räknas inte
  assertEquals(L.effectiveTarget({ ...t, target_kw: 4 }, peaks), 5);
});
Deno.test("budgeten minskar när timmen är tung", () => {
  const b = L.chargerBudgetW({ counts: true, target_kw: 6, used_kwh: 4, elapsed_h: .5, remaining_h: .5, house_w: 9000, chargers_w: 7000 })!;
  assertAlmostEquals(b, 3400 - 2000, 1);
  assertEquals(L.chargerBudgetW({ counts: false, target_kw: 6, used_kwh: 9, elapsed_h: .5, remaining_h: .5, house_w: 1, chargers_w: 0 }), null);
});
Deno.test("fördelning efter prioritet, minsta ström och säkring", () => {
  assertEquals(L.allocate([st("Zaptec", 2), st("Halo", 1)], 6000, null), { Halo: 8, Zaptec: 0 });
  assertEquals(L.allocate([st("Halo", 1), st("Zaptec", 2)], null, 14), { Halo: 14, Zaptec: 0 });
  assertEquals(L.allocate([st("Halo", 1), st("Zaptec", 2)], null, null), { Halo: 16, Zaptec: 16 });
  assertEquals(L.allocate([st("Halo", 1), st("Zaptec", 0)], 6000, null), { Halo: 0, Zaptec: 8 });
  assertEquals(L.fuseHeadroomA(20, [18, 10, null], 10), 11);
});
Deno.test("22 kWh på 11 kW tar två billigaste timmarna", () => {
  const now = at(14, 18);
  const plans = L.planChargingAll([ch("Halo", "chargeamps", 1, 22)], dayPrices(now, PR), T, now, 11.04);
  assertEquals(hours(plans.Halo), [0, 1]);
  assert(L.planActive(plans.Halo, L.fromLocal(2026, 12, 15, 0, 30), 60));
  assert(!L.planActive(plans.Halo, L.fromLocal(2026, 12, 15, 2, 30), 60));
});
Deno.test("delad kapacitet: ingen timme dubbelbokas", () => {
  const now = at(14, 18), cs = [ch("Halo", "chargeamps", 1, 11), ch("Zaptec", "zaptec", 2, 11)];
  const p = L.planChargingAll(cs, dayPrices(now, PR), T, now, 11.04);
  assertEquals(hours(p.Halo), [0]); assertEquals(hours(p.Zaptec), [1]);
  assert(p.Halo.energy_kwh >= 10.9);
  const q = L.planChargingAll(cs, dayPrices(now, PR), T, now, 11.04, "Zaptec");
  assertEquals(hours(q.Zaptec), [0]); assertEquals(hours(q.Halo), [1]);
});
Deno.test("värmeplan: förvärmer billigt och kallt, sänker dyrt", () => {
  const now = at(14, 0), p = dayPrices(now, [0.2, 0.2, 0.3, 0.5, 0.8, 1.0, 2.0, 2.5]);
  const wx = (c: number) => Array.from({ length: 8 }, (_, i) => ({ time: new Date(now.getTime() + i * 3600e3), temp: c }));
  let s = L.planHeat(HP, p, wx(-5), T, now);
  assertEquals(s[0].offset, 2); assertEquals(s.at(-1)!.offset, -3);
  s = L.planHeat(HP, p, wx(-20), T, now);
  assertEquals(s.at(-1)!.offset, -1);
  assert(L.planHeat(HP, dayPrices(now, [0.5, 0.52, 0.51, 0.55]), [], T, now).every((x) => x.offset === 0));
});
Deno.test("innetemperatur och elpatron", () => {
  const d = L.heatDecision(HP, step(-3), 19.6, "auto", "off");
  assertEquals([d.offset, d.addition_on, d.safety], [2, true, true]);
  assertEquals(L.heatDecision(HP, step(-3), 20.3).offset, 0);
  const e = L.heatDecision(HP, step(-3), 21.5);
  assertEquals([e.offset, e.addition_on], [-3, false]);
  assert(!L.heatDecision(HP, step(1), 21.5, "auto", "auto", true).addition_on);
  assert(L.heatDecision(HP, step(-3), 21.5, "auto", "on").addition_on);
  assertEquals(L.heatDecision(HP, step(-3), 21.5, "komfort").offset, 0);
  assertEquals(L.heatDecision(HP, step(2), 23.4).offset, 0);
});

Deno.test("solel på faserna lyfter säkringsgränsen för laddning", () => {
  // Ingen export: som förut, varje fas räknas som köp.
  assertEquals(L.fuseHeadroomA(20, [18, 10, null], 10, 1, 0), 11);
  // Alla faser matar ut 14 A (ca 10 kW sol, 0 kW köp): laddarna får hela säkringen.
  assertAlmostEquals(L.fuseHeadroomA(20, [14, 14, 14], 0, 1, 14 * 3 * 240)!, 17.3, 0.1); // räknar med 250 V för säkerhets skull
  // Samma läge med laddaren på 6 A: utrymmet räknas från säkringen, inte från husets totala förbrukning.
  assertAlmostEquals(L.fuseHeadroomA(20, [8, 8, 8], 6, 1, 8 * 3 * 240)!, 24, 0.1);
  // Huset köper 15 A per fas trots sol (solen täcker en del): laddaren som drar 16 A kan behålla 20 A nät.
  assertEquals(L.fuseHeadroomA(20, [15, 15, 15], 16, 1, 0), 20);
  // Ojämn last: en fas kan köpa. Exporten 2 kW räcker inte för att utesluta det.
  assertEquals(L.fuseHeadroomA(20, [12, 2, 2], 0, 1, 2000), 11);
  // Tecken från mätaren (negativt = export) används direkt.
  assertEquals(L.phaseImportA([-5, 3, 2], 1000), [-5, 3, 2]);
});
Deno.test("ett moln: laddningen stryps direkt när nätströmmen går över säkringen", () => {
  // Laddar 16 A, molnet kommer och fasen visar 24 A köp: laddaren får bara 16 - (24 - 19) = 11 A.
  assertEquals(L.allocate([st("Halo", 1)], null, L.fuseHeadroomA(20, [24, 22, 23], 16, 1, 0)), { Halo: 11 });
});
Deno.test("ladda på solöverskott med marginal mot av och på", () => {
  const c = (name: string, priority: number, running = false) => ({ name, phases: 3, min_a: 6, max_a: 16, priority, running });
  assertEquals(L.solarCaps([c("Halo", 1), c("Zaptec", 2)], 5000), { Halo: 7, Zaptec: 0 });
  assertEquals(L.solarCaps([c("Halo", 1)], 3000), { Halo: 0 });                // för lite för att starta
  assertEquals(L.solarCaps([c("Halo", 1, true)], 3000), { Halo: 6 });          // men räcker för att fortsätta
  assertEquals(L.solarCaps([c("Halo", 1, true)], 1500), { Halo: 0 });          // nu är det för molnigt
  assertEquals(L.solarSurplusW(2000, 0, 4140), 6140);
  assertEquals(L.allocate([{ ...st("Halo", 1), cap_a: 7 }], null, 19), { Halo: 7 });
});
