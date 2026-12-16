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
  assertEquals(L.allocate([st("Halo", 1), st("Zaptec", 2)], null, 14), { Halo: 7, Zaptec: 7 });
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

// ---- elbilar via Tibber Data API ----
const CAR_JSON = { id: "dev-1", externalId: "kia:KNAC381AFR5012345", info: { name: "", brand: "Kia", model: "EV6" },
  capabilities: [
    { id: "storage.stateOfCharge", value: 42, unit: "%" }, { id: "storage.targetStateOfCharge", value: "80", unit: "%" },
    { id: "range.remaining", value: 210000, unit: "m" }, { id: "connector.status", value: "connected" },
    { id: "charging.status", value: "idle" }] };

Deno.test("bil från Tibber Data API tolkas", () => {
  const c = L.parseVehicle(CAR_JSON);
  assertEquals([c.id, c.brand, c.model, c.vin, c.soc, c.target_soc, c.range_km, c.plug, c.charging],
    ["dev-1", "Kia", "EV6", "KNAC381AFR5012345", 42, 80, 210, "connected", "idle"]);
  assertEquals(L.parseVehicle({ id: "x", capabilities: [] }).soc, null);
});

Deno.test("bilar kopplas till rätt laddare och behovet räknas från batterinivån", () => {
  const now = at(14, 18);
  const kia = L.parseVehicle(CAR_JSON, now);
  const c4 = L.parseVehicle({ id: "dev-2", info: { brand: "Citroën", model: "ë-C4" },
    capabilities: [{ id: "storage.stateOfCharge", value: 70 }] }, now);
  const halo = { ...ch("Halo", "chargeamps", 1, 20), car: "Kia EV6" }, zap = { ...ch("Zaptec", "zaptec", 2, 20), car: "Citroën ë-C4" };
  const m = L.matchCars([halo, zap], [c4, kia]);
  assertEquals([m.Halo?.id, m.Zaptec?.id], ["dev-1", "dev-2"]);
  // valt id vinner över namnet
  assertEquals(L.matchCars([{ ...halo, vehicle: "dev-2" }, zap], [c4, kia]).Halo?.id, "dev-2");
  assertEquals(L.batteryKwh(halo, kia), 77);
  assertEquals(L.batteryKwh(zap, c4), 50);
  const need = L.energyNeeds([halo, zap], { target_soc: { Zaptec: 60 } }, m, now);
  assertAlmostEquals(need.Halo, (80 - 42) / 100 * 77 / 0.9, 0.1);
  assertEquals(need.Zaptec, 0);  // redan över målet
  // gammal batterinivå: använd inställt värde
  const old = L.energyNeeds([halo], { energy_kwh: { Halo: 15 } }, m, new Date(now.getTime() + 13 * 3600e3));
  assertEquals(old.Halo, 15);
  // planen laddar 0 kWh när bilen redan är full
  const plan = L.planChargingAll([zap], dayPrices(at(14, 22), PR), T, at(14, 21), 11, null, need);
  assertEquals(Object.keys(plan.Zaptec.kw).length, 0);
});

Deno.test("PKCE-utmaning (SHA-256, base64url)", async () => {
  const { pkceChallenge } = await import("../_shared/vehicles.ts");
  assertEquals(await pkceChallenge("dBjftJeZ4CVP-mJ92K9qA7d1Wf8QQHr5FHm1-7m8D2c"), "ClnxhgLuGD6ZvbBjCIp7-5tJ6zAq-s8Jkh-psH0O7sw");
});

Deno.test("laddarnas status tolkas lika för Zaptec och Charge Amps", async () => {
  const { zaptecMode, chargeAmpsMode } = await import("../_shared/devices.ts");
  assertEquals([1, 2, 3, 5, 0].map((x) => zaptecMode(x)), ["ingen_bil", "ansluten", "laddar", "klar", "okand"]);
  assertEquals(zaptecMode(3, false), "offline");
  assertEquals(["Available", "Connected", "Charging", "Finishing", "SuspendedEV", "Error"].map((x) => chargeAmpsMode(x)),
    ["ingen_bil", "ansluten", "laddar", "klar", "klar", "fel"]);
  assertEquals(chargeAmpsMode("Charging", false), "offline");
});

Deno.test("två bilar delar lika, prioriterad får allt eller 70 %", () => {
  const two = [st("Halo", 1), st("Zaptec", 2)];
  assertEquals(L.allocate(two, null, 20), { Halo: 10, Zaptec: 10 });
  assertEquals(L.allocate(two, null, 20, "Zaptec", 1), { Halo: 0, Zaptec: 16 });       // 4 A över räcker inte till Halo
  assertEquals(L.allocate(two, null, 24, "Zaptec", 1), { Halo: 8, Zaptec: 16 });       // resten går vidare
  assertEquals(L.allocate(two, null, 20, "Zaptec", 0.7), { Halo: 6, Zaptec: 14 });
  assertEquals(L.allocate(two, 16 * 690, null, "Halo", 0.7), { Halo: 10, Zaptec: 6 }); // Zaptec får minsta ström, effektbudget delas på samma sätt
  // en enfasladdare tillsammans med en trefasladdare
  const one = { ...st("Zaptec", 2), phases: 1 };
  assertEquals(L.allocate([st("Halo", 1), one], 6900, null), { Halo: 6, Zaptec: 12 });
});
Deno.test("takpris och bekvämlighet under 50 öre", () => {
  const now = at(14, 18);
  const capped = L.capPrices(dayPrices(now, [2.0, 0.5, 1.2]), 0.89);
  assertEquals(capped.map((p) => p.sek), [0.89, 0.5, 0.89]);
  // under 50 öre utan stor skillnad: alla timmar lika billiga, bilen laddar så tidigt som möjligt
  const flat = dayPrices(now, [0.45, 0.40, 0.30, 0.35, 0.42, 0.44, 0.41]);
  const p = L.planChargingAll([ch("Halo", "chargeamps", 1, 11)], L.planningPrices(flat, 0.5), T, now, 11.04);
  assertEquals(hours(p.Halo), [22]);   // första timmen utanför effekttiden
  // stor skillnad inom några timmar: väntar på den riktigt billiga timmen
  const dip = dayPrices(now, [0.45, 0.45, 0.45, 0.45, 0.45, 0.05, 0.45]);
  const q = L.planChargingAll([ch("Halo", "chargeamps", 1, 11)], L.planningPrices(dip, 0.5), T, now, 11.04);
  assertEquals(hours(q.Halo), [23]);
  // värmen sänks inte för små skillnader under 50 öre, men gör det över
  const wx = Array.from({ length: 8 }, (_, i) => ({ time: new Date(now.getTime() + i * 3600e3), temp: 0 }));
  const h = L.planHeat(HP, dayPrices(now, [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.48, 0.49]), wx, T, now, 0.5);
  assert(h.every((x) => x.offset >= 0));
  const h2 = L.planHeat(HP, dayPrices(now, [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.48, 0.49]), wx, T, now);
  assert(h2.some((x) => x.offset < 0));
});
