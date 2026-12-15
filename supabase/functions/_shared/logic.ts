// Ren styrlogik utan nätverk: tariff, planering, effektvakt och värmebeslut.
// Motsvarar Python-modulerna tariff.py, planner.py och peakguard.py.

export const TZ = "Europe/Stockholm";
export const VOLT = 230;

export interface Tariff {
  measure_minutes: number; window_start: string; window_end: string; weekdays_only: boolean;
  months: number[]; peaks_per_month: number; one_peak_per_day: boolean;
  price_per_kw: number; target_kw: number; main_fuse_a: number;
}
export interface ChargerCfg {
  name: string; type: "zaptec" | "chargeamps"; car?: string; id?: string; connector?: number;
  phases: number; min_a: number; max_a: number; priority: number; energy_kwh: number; ready_by: string;
  vehicle?: string; battery_kwh?: number;   // bil i Tibber-kontot (enhets-id, tomt = automatiskt) och batteristorlek
}
export interface HeatCfg {
  device_id?: string; offset_param: string; min_offset: number; max_offset: number; preheat_below_c: number;
  indoor_temp_param: string; min_indoor_c: number; max_indoor_c: number;
  addition_param: string; addition_on_value: number; addition_off_value: number;
}
export interface Config {
  area: string; lat: number; lon: number; dry_run: boolean; charging_capacity_kw: number;
  /** Ladda på solöverskott även utanför planen (saknas = på). */
  solar_charging?: boolean;
  tariff: Tariff; chargers: ChargerCfg[]; heatpump: HeatCfg;
}
export interface Settings {
  charger_mode?: Record<string, "auto" | "on" | "off">; priority?: string | null;
  energy_kwh?: Record<string, number>; ready_by?: Record<string, string>;
  heat_mode?: "auto" | "komfort"; addition_mode?: "auto" | "on" | "off"; min_indoor_c?: number | null;
  target_soc?: Record<string, number>;
}
export interface PriceSlot { start: Date; end: Date; sek: number }
export interface WeatherPoint { time: Date; temp: number }

// ---- tid i Sverige ----------------------------------------------------------
const fmt = new Intl.DateTimeFormat("sv-SE", {
  timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  second: "2-digit", weekday: "short", hourCycle: "h23",
});
export interface Local { y: number; mo: number; d: number; h: number; mi: number; s: number; wd: number; date: string }
const WD: Record<string, number> = { "mån": 0, "tis": 1, "ons": 2, "tors": 3, "fre": 4, "lör": 5, "sön": 6 };
export function local(t: Date): Local {
  const p: Record<string, string> = {};
  for (const x of fmt.formatToParts(t)) p[x.type] = x.value;
  const y = +p.year, mo = +p.month, d = +p.day;
  return { y, mo, d, h: +p.hour, mi: +p.minute, s: +p.second, wd: WD[p.weekday.replace(".", "")] ?? 0,
    date: `${p.year}-${p.month}-${p.day}` };
}
/** UTC-tid för en lokal svensk tidpunkt. */
export function fromLocal(y: number, mo: number, d: number, h: number, mi: number): Date {
  const guess = new Date(Date.UTC(y, mo - 1, d, h, mi));
  const l = local(guess);
  const off = Date.UTC(l.y, l.mo - 1, l.d, l.h, l.mi) - guess.getTime();
  return new Date(guess.getTime() - off);
}
const hm = (s: string) => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };

export function counts(t: Tariff, ts: Date): boolean {
  const l = local(ts);
  if (t.months?.length && !t.months.includes(l.mo)) return false;
  if (t.weekdays_only && l.wd >= 5) return false;
  const m = l.h * 60 + l.mi, a = hm(t.window_start), b = hm(t.window_end);
  return a <= b ? a <= m && m < b : m >= a || m < b;
}

export function periodStart(ts: Date, minutes: number): Date {
  const l = local(ts);
  const m = Math.floor((l.h * 60 + l.mi) / minutes) * minutes;
  return fromLocal(l.y, l.mo, l.d, Math.floor(m / 60), m % 60);
}

export function nextDeadline(now: Date, readyBy: string): Date {
  const l = local(now);
  const [h, m] = readyBy.split(":").map(Number);
  let d = fromLocal(l.y, l.mo, l.d, h, m);
  if (d <= now) {
    const tm = new Date(now.getTime() + 24 * 3600e3), lt = local(tm);
    d = fromLocal(lt.y, lt.mo, lt.d, h, m);
  }
  return d;
}

// ---- effekttoppar -------------------------------------------------------------
/** periods: förbrukning per mätperiod (kWh). Ger månadens toppar i kW (högst först). */
export function monthPeaks(t: Tariff, periods: { start: Date; kwh: number }[], month: string): number[] {
  const h = t.measure_minutes / 60;
  const vals: { day: string; kw: number }[] = periods
    .filter((p) => counts(t, p.start) && local(p.start).date.startsWith(month))
    .map((p) => ({ day: local(p.start).date, kw: p.kwh / h }));
  let list: number[];
  if (t.one_peak_per_day) {
    const byDay = new Map<string, number>();
    for (const v of vals) byDay.set(v.day, Math.max(byDay.get(v.day) ?? 0, v.kw));
    list = [...byDay.values()];
  } else list = vals.map((v) => v.kw);
  return list.sort((a, b) => b - a).slice(0, t.peaks_per_month);
}
export function effectiveTarget(t: Tariff, peaks: number[]): number {
  return peaks.length >= t.peaks_per_month ? Math.max(t.target_kw, peaks[peaks.length - 1]) : t.target_kw;
}

// ---- effektvakt -------------------------------------------------------------------
export interface ChargerState {
  name: string; phases: number; min_a: number; max_a: number; priority: number; wants: boolean; current_a: number;
  /** Tak för laddning som bara går på solöverskott (A). Saknas = inget extra tak. */
  cap_a?: number;
}

export function chargerBudgetW(o: { counts: boolean; target_kw: number; used_kwh: number; elapsed_h: number; remaining_h: number; house_w: number; chargers_w: number; margin?: number }): number | null {
  if (!o.counts) return null;
  const total = o.elapsed_h + o.remaining_h;
  const budget = o.target_kw * total * (o.margin ?? 0.95) - o.used_kwh;
  const allowed = budget / Math.max(o.remaining_h, 1 / 60) * 1000;
  return Math.max(0, allowed - Math.max(0, o.house_w - o.chargers_w));
}

/** Spänning för att räkna om exporterad effekt till ström. Hellre för hög än för låg: då räknar vi med mindre
 * export per fas, och fasen antas köpa mer än den gör. */
const EXPORT_VOLT = 250;

/**
 * Övre gräns för strömmen in från nätet per fas (A).
 * Huvudsäkringen ser bara nätströmmen, och solelen tillverkas innanför den. Pulse mäter strömmen per fas utan
 * riktning, så en fas som matar ut solel ser ut som en som köper. När Pulse visar export kan högst
 * summa(fasström) - export/U av strömmen vara köp, och det används som tak per fas. Utan export räknas varje
 * fas som köp (som förut).
 */
export function phaseImportA(currents: (number | null)[], exportW = 0): (number | null)[] {
  const known = currents.filter((c): c is number => c != null);
  // Saknas export, eller visar mätaren redan riktning (negativ = export), används värdena som de är.
  if (!known.length || !(exportW > 0) || known.some((c) => c < 0)) return currents;
  const bound = Math.max(0, known.reduce((s, c) => s + c, 0) - exportW / EXPORT_VOLT);
  return currents.map((c) => (c == null ? null : Math.min(c, bound)));
}

/** Hur många ampere laddarna tillsammans får ta per fas utan att nätströmmen går över huvudsäkringen.
 * Laddarnas egen ström räknas bort från mätningen, och solel på samma fas ger mer utrymme. */
export function fuseHeadroomA(fuse: number, currents: (number | null)[], chargersA: number, margin = 1, exportW = 0): number | null {
  const known = phaseImportA(currents, exportW).filter((c): c is number => c != null);
  if (!known.length) return null;
  return Math.max(0, fuse - margin - (Math.max(...known) - chargersA));
}

/** Solöverskott (W) som laddarna kan ta: export just nu plus det laddarna redan drar, minus köp. */
export function solarSurplusW(exportW: number, importW: number, chargersW: number): number {
  return Math.max(0, (exportW || 0) - (importW || 0) + chargersW);
}

/**
 * Vilka laddare som ska ladda på solöverskott, och med högst hur många ampere.
 * Startar när överskottet räcker till minsta ström och fortsätter tills det är under hälften av det,
 * så att ett kort moln inte slår av och på laddningen.
 */
export function solarCaps(cs: { name: string; phases: number; min_a: number; max_a: number; priority: number; running: boolean }[],
  surplusW: number): Record<string, number> {
  const out: Record<string, number> = {};
  let rem = surplusW;
  for (const c of [...cs].sort((a, b) => a.priority - b.priority)) {
    const per = VOLT * c.phases, need = c.min_a * per;
    if (rem >= need || (c.running && rem >= need / 2)) {
      const a = Math.min(c.max_a, Math.max(c.min_a, Math.floor(rem / per)));
      out[c.name] = a;
      rem -= a * per;
    } else out[c.name] = 0;
  }
  return out;
}

export function allocate(cs: ChargerState[], budgetW: number | null, fuseA: number | null): Record<string, number> {
  const out: Record<string, number> = {};
  let rem = budgetW ?? Infinity, fuse = fuseA;
  for (const c of [...cs].sort((a, b) => a.priority - b.priority)) {
    if (!c.wants) { out[c.name] = 0; continue; }
    let a = Math.min(c.max_a, c.cap_a ?? Infinity, rem / (VOLT * c.phases));
    if (fuse != null) a = Math.min(a, fuse);
    a = Math.floor(a);
    if (a < c.min_a) { out[c.name] = 0; continue; }
    out[c.name] = a;
    rem -= a * VOLT * c.phases;
    if (fuse != null) fuse -= a;
  }
  return out;
}

// ---- planering ------------------------------------------------------------------
export interface ChargePlan { charger: string; kw: Record<string, number>; deadline: string; energy_kwh: number; need_kwh: number }

export function planChargingAll(chargers: ChargerCfg[], prices: PriceSlot[], t: Tariff, now: Date, capacityKw: number,
  priority?: string | null, energy?: Record<string, number>, penalty = 0.5): Record<string, ChargePlan> {
  const order = [...chargers].sort((a, b) => ((a.name !== priority ? 1 : 0) - (b.name !== priority ? 1 : 0)) || a.priority - b.priority);
  const left = new Map<number, number>();
  const plans: Record<string, ChargePlan> = {};
  const cost = (p: PriceSlot) => p.sek + (counts(t, p.start) ? penalty : 0);
  for (const c of order) {
    const deadline = nextDeadline(now, c.ready_by);
    const need = energy?.[c.name] ?? c.energy_kwh;
    const maxKw = c.max_a * VOLT * c.phases / 1000, minKw = c.min_a * VOLT * c.phases / 1000;
    let got = 0;
    const kw: Record<string, number> = {};
    const cands = prices.filter((p) => p.end > now && p.start < deadline)
      .sort((a, b) => cost(a) - cost(b) || a.start.getTime() - b.start.getTime());
    for (const p of cands) {
      if (got >= need - 1e-6) break;
      const k = p.start.getTime();
      const avail = Math.min(maxKw, left.get(k) ?? capacityKw);
      if (avail < minKw) continue;
      const hours = (p.end.getTime() - Math.max(p.start.getTime(), now.getTime())) / 3600e3;
      let take = hours > 0 ? Math.min(avail, (need - got) / hours) : 0;
      take = Math.max(take, minKw);
      kw[p.start.toISOString()] = Math.round(take * 100) / 100;
      left.set(k, (left.get(k) ?? capacityKw) - take);
      got += take * hours;
    }
    plans[c.name] = { charger: c.name, kw, deadline: deadline.toISOString(), energy_kwh: Math.round(got * 10) / 10, need_kwh: need };
  }
  return plans;
}
export function planActive(plan: ChargePlan | undefined, now: Date, slotMin: number): boolean {
  if (!plan) return false;
  return Object.keys(plan.kw).some((s) => { const t = Date.parse(s); return t <= now.getTime() && now.getTime() < t + slotMin * 60e3; });
}

export function tempAt(f: WeatherPoint[], when: Date): number | null {
  if (!f.length) return null;
  return f.reduce((a, b) => Math.abs(b.time.getTime() - when.getTime()) < Math.abs(a.time.getTime() - when.getTime()) ? b : a).temp;
}
const sv = (v: number, d = 2) => v.toFixed(d).replace(".", ",");

export interface HeatStep { start: string; offset: number; reason: string }
export function planHeat(hp: HeatCfg, prices: PriceSlot[], f: WeatherPoint[], t: Tariff, now: Date): HeatStep[] {
  const up = prices.filter((p) => p.end > now);
  if (!up.length) return [];
  const r = up.map((p) => p.sek).sort((a, b) => a - b);
  const low = r[Math.floor(r.length / 4)], high = r[Math.floor(r.length * 3 / 4)], spread = r[r.length - 1] - r[0];
  return up.map((p) => {
    const temp = tempAt(f, p.start);
    const cold = temp != null && temp < hp.preheat_below_c, veryCold = temp != null && temp < -15;
    let off: number, why: string;
    if (spread < 0.10) [off, why] = [0, "Liten prisskillnad, värmer som vanligt"];
    else if (p.sek <= low) {
      [off, why] = cold ? [hp.max_offset, "Billigt och kallt: förvärmer huset"] : [1, "Billigt: höjer värmen lite"];
      if (counts(t, p.start) && off > 1) [off, why] = [1, "Billigt, men inom effekttiden: höjer lite"];
    } else if (p.sek >= high) [off, why] = veryCold ? [-1, "Dyrt men mycket kallt: sänker bara lite"] : [hp.min_offset, "Dyrt: sänker värmen en stund"];
    else [off, why] = [0, "Normalpris: värmer som vanligt"];
    off = Math.max(hp.min_offset, Math.min(hp.max_offset, off));
    const extra = `${sv(p.sek)} kr/kWh` + (temp != null ? `, ${Math.round(temp)} °C ute` : "");
    return { start: p.start.toISOString(), offset: off, reason: `${why} (${extra}).` };
  });
}
export function heatStepNow(steps: HeatStep[], now: Date): HeatStep | null {
  const c = steps.filter((s) => Date.parse(s.start) <= now.getTime());
  return c.length ? c[c.length - 1] : null;
}
export interface HeatDecision { offset: number; addition_on: boolean; reason: string; safety: boolean }
export function heatDecision(hp: HeatCfg, step: HeatStep | null, indoor: number | null, mode = "auto", additionMode = "auto", peakTight = false): HeatDecision {
  let offset = step?.offset ?? 0, reason = step?.reason ?? "Inga priser ännu: värmer som vanligt.";
  if (mode === "komfort" && offset < 0) [offset, reason] = [0, "Komfortläge: sänker inte värmen."];
  if (indoor != null) {
    if (indoor < hp.min_indoor_c) return { offset: hp.max_offset, addition_on: true, safety: true,
      reason: `Inne är det ${sv(indoor, 1)} °C, under lägsta ${sv(hp.min_indoor_c, 1)} °C: värmer och tillåter elpatronen.` };
    if (indoor < hp.min_indoor_c + 0.5 && offset < 0) [offset, reason] = [0, `Inne är det ${sv(indoor, 1)} °C, nära lägsta gränsen: sänker inte värmen.`];
    else if (indoor > hp.max_indoor_c && offset > 0) [offset, reason] = [0, `Inne är det ${sv(indoor, 1)} °C, varmt nog: förvärmer inte.`];
  }
  const add = additionMode === "on" ? true : additionMode === "off" ? false : !(peakTight || offset < 0);
  return { offset, addition_on: add, reason, safety: false };
}

// ---- elbilar ------------------------------------------------------------------
/** En bil som den syns i Tibber Data API. */
export interface Car {
  id: string; name: string; brand: string; model: string; vin: string;
  soc: number | null; target_soc: number | null; range_km: number | null;
  plug: string | null; charging: string | null; ts: string;
}
const DEFAULT_BATTERY: [RegExp, number][] = [[/ev6/i, 77], [/c4|citro/i, 50], [/kia/i, 64]];
/** Användbar batteristorlek i kWh: från konfigurationen, annars en gissning utifrån bilmodellen. */
export function batteryKwh(c: ChargerCfg, car?: Car | null): number {
  if (c.battery_kwh) return c.battery_kwh;
  const txt = `${car?.brand ?? ""} ${car?.model ?? ""} ${car?.name ?? ""} ${c.car ?? ""}`;
  return DEFAULT_BATTERY.find(([re]) => re.test(txt))?.[1] ?? 60;
}
/** Energi från elnätet för att gå från soc till target (laddförluster ca 10 %). */
export function needKwh(soc: number, target: number, battery: number, eff = 0.9): number {
  return Math.round(Math.max(0, (target - soc) / 100 * battery / eff) * 10) / 10;
}
// deno-lint-ignore no-explicit-any
export function parseVehicle(d: any, now = new Date()): Car {
  const caps: { id: string; value: unknown; unit?: string }[] = d.capabilities ?? d.Capabilities ?? [];
  const cap = (id: string) => caps.find((c: any) => (c.id ?? c.ID) === id) as any;
  const n = (id: string) => { const c = cap(id); const v = Number(c?.value ?? c?.Value); return c && Number.isFinite(v) ? v : null; };
  const s = (id: string) => { const c = cap(id); const v = c?.value ?? c?.Value; return typeof v === "string" ? v : null; };
  let range = n("range.remaining");
  const ru = String(cap("range.remaining")?.unit ?? "");
  if (range != null) range = ru === "m" ? range / 1000 : /^mi/.test(ru) ? range * 1.609344 : range;
  const info = d.info ?? d.Info ?? {};
  const ext = String(d.externalId ?? d.ExternalID ?? "");
  return {
    id: String(d.id ?? d.ID ?? ""), name: String(info.name ?? info.Name ?? "").trim(),
    brand: String(info.brand ?? info.Brand ?? "").trim(), model: String(info.model ?? info.Model ?? "").trim(),
    vin: ext.includes(":") ? ext.split(":").slice(1).join(":") : ext,
    soc: n("storage.stateOfCharge"), target_soc: n("storage.targetStateOfCharge"),
    range_km: range == null ? null : Math.round(range),
    plug: s("connector.status"), charging: s("charging.status"), ts: now.toISOString(),
  };
}
const norm = (x: string) => x.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
/** Vilken bil hör till vilken laddare: valt id först, sedan bilmärke/modell i laddarens bilnamn, sist i tur och ordning. */
export function matchCars(chargers: ChargerCfg[], cars: Car[]): Record<string, Car | null> {
  const out: Record<string, Car | null> = {}, used = new Set<string>();
  for (const c of chargers) {
    const car = c.vehicle ? cars.find((x) => x.id === c.vehicle || x.vin === c.vehicle) : undefined;
    out[c.name] = car ?? null;
    if (car) used.add(car.id);
  }
  for (const c of chargers) {
    if (out[c.name] || c.vehicle) continue;
    const want = norm(c.car ?? "");
    const car = cars.find((x) => !used.has(x.id) && want && [x.brand, x.model, x.name].some((t) => {
      const v = norm(t); return v.length > 1 && (want.includes(v) || v.includes(want));
    }));
    if (car) { out[c.name] = car; used.add(car.id); }
  }
  return out;
}
/** Energibehov per laddare: från bilens batterinivå när den är känd och färsk, annars det inställda värdet. */
export function energyNeeds(chargers: ChargerCfg[], s: Settings, cars: Record<string, Car | null>, now: Date, maxAgeH = 12): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of chargers) {
    const car = cars[c.name];
    const fresh = car && car.soc != null && now.getTime() - Date.parse(car.ts) < maxAgeH * 3600e3;
    if (fresh) out[c.name] = needKwh(car!.soc!, s.target_soc?.[c.name] ?? 80, batteryKwh(c, car));
    else out[c.name] = s.energy_kwh?.[c.name] ?? c.energy_kwh;
  }
  return out;
}
