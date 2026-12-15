// hem-tick: körs varje minut av pg_cron. Läser Pulse, loggar, planerar, styr laddare och värmepump.
import * as L from "../_shared/logic.ts";
import { fetchHomeId, fetchLive, fetchPrices, fetchPricesDay, fetchSmhi, fetchTibberHistory, type TibberHour } from "../_shared/sources.ts";
import { Saj } from "../_shared/saj.ts";
import { ChargeAmps, MyUplink, Zaptec } from "../_shared/devices.ts";
import { cronKey, effectiveConfig, getSecret, loadAll, loadSecrets, logEvent, saveState, setSecret, sql } from "../_shared/db.ts";
import { fetchCars, refreshTokens, TokenExpired, type Tokens } from "../_shared/vehicles.ts";

const WRITE_INTERVAL_MS = 60e3;
const CARS_INTERVAL_MS = 10 * 60e3;

/** Läser bilarnas batterinivå via Tibber Data API var 10:e minut. */
async function updateCars(sec: Record<string, string | undefined>, state: Record<string, any>, now: Date, errors: Record<string, string>) {
  if (!sec.tibber_client_id || !sec.tibber_client_secret) return;
  const raw = await getSecret("tibber_tokens");
  if (!raw) return;
  if (!state.cars_force && state.cars_at && now.getTime() - Date.parse(state.cars_at) < CARS_INTERVAL_MS) {
    if (state.cars_error) errors.bilar = state.cars_error;
    return;
  }
  state.cars_at = now.toISOString(); state.cars_force = false;
  let t: Tokens = JSON.parse(raw);
  const refresh = async () => {
    t = await refreshTokens(sec.tibber_client_id!, sec.tibber_client_secret!, t.refresh);
    await setSecret("tibber_tokens", JSON.stringify(t));
  };
  try {
    if (t.exp < now.getTime() + 120e3) await refresh();
    let cars;
    try { cars = await fetchCars(t.access, now); }
    catch (e) { if (!(e instanceof TokenExpired)) throw e; await refresh(); cars = await fetchCars(t.access, now); }
    state.cars = cars; state.cars_error = null;
  } catch (e) {
    const msg = /inloggning 4\d\d/.test(String(e)) ? "Tibber-kopplingen har gått ut. Logga in hos Tibber igen under Inställningar." : String(e);
    state.cars_error = msg; errors.bilar = msg;
  }
}

async function loadPrices(area: string, now: Date): Promise<L.PriceSlot[]> {
  const rows = await sql`select start, "end", sek_per_kwh from hem.prices where area = ${area} and "end" > ${now} order by start`;
  return rows.map((r) => ({ start: new Date(r.start), end: new Date(r.end), sek: Number(r.sek_per_kwh) }));
}

async function periodsThisMonth(t: L.Tariff, now: Date) {
  const l = L.local(now);
  const monthStart = L.fromLocal(l.y, l.mo, 1, 0, 0);
  const m = t.measure_minutes * 60;
  const rows = await sql`
    select to_timestamp(floor(extract(epoch from start) / ${m}) * ${m}) as p, sum(kwh) as kwh
    from hem.energy where start >= ${monthStart} group by p order by p`;
  return rows.map((r) => ({ start: new Date(r.p), kwh: Number(r.kwh) }));
}

/** Hindrar att två körningar (cron + knapptryck i appen) styr samtidigt. */
async function lock(): Promise<boolean> {
  const r = await sql`update hem.state set data = data || jsonb_build_object('lock_until', now() + interval '100 seconds')
    where id = 1 and coalesce((data->>'lock_until')::timestamptz, '-infinity') < now() returning id`;
  return r.length > 0;
}

const PRICES_FROM = "2022-11-01"; // elprisetjustnu.se har priser från november 2022

async function saveTibberHours(rows: TibberHour[]) {
  if (!rows.length) return;
  await sql`insert into hem.hourly ${sql(rows.map((r) => ({ hour: r.from, kwh: r.kwh, tibber_cost_sek: r.cost, export_kwh: r.export_kwh,
      src: r.kwh == null ? null : "tibber" })))}
    on conflict (hour) do update set kwh = coalesce(excluded.kwh, hem.hourly.kwh),
      tibber_cost_sek = coalesce(excluded.tibber_cost_sek, hem.hourly.tibber_cost_sek),
      export_kwh = coalesce(excluded.export_kwh, hem.hourly.export_kwh),
      src = coalesce(excluded.src, hem.hourly.src)`;
  await sql`select hem.rollup(${rows[0].from}, ${new Date(rows[rows.length - 1].from.getTime() + 3600e3)})`;
}

const prevDay = (day: string) => { const [y, m, d] = day.split("-").map(Number); return L.local(L.fromLocal(y, m, d - 1, 12, 0)).date; };

export async function historyStep(state: Record<string, any>, token: string | undefined, homeId: string | undefined, area: string, now: Date) {
  const l = L.local(now);
  if (token && homeId) {
    if (state.tibber_back !== "klar") {
      // Bakåt en månad i taget tills Tibber inte har mer
      const rows = await fetchTibberHistory(token, homeId, state.tibber_back ? new Date(state.tibber_back) : undefined);
      const withKwh = rows.filter((r) => r.kwh != null);
      await saveTibberHours(rows);
      state.tibber_back = withKwh.length ? rows[0].from.toISOString() : "klar";
    } else if (state.tibber_daily !== l.date && l.h >= 3) {
      // Varje natt: senaste månadens mätardata (rättar egna mätningar)
      await saveTibberHours(await fetchTibberHistory(token, homeId));
      state.tibber_daily = l.date;
    }
  }
  if (state.price_back !== "klar") {
    let day = state.price_back as string | undefined;
    if (!day) {
      const [r] = await sql`select min(hour) as h from hem.hourly where spot_sek_per_kwh is not null`;
      day = prevDay(r?.h ? L.local(new Date(r.h)).date : l.date);
    }
    if (day < PRICES_FROM) { state.price_back = "klar"; return; }
    const p = await fetchPricesDay(area, day);
    if (p.length) {
      await sql`insert into hem.prices ${sql(p.map((s) => ({ area, start: s.start, end: s.end, sek_per_kwh: s.sek })))}
                on conflict (area, start) do nothing`;
      await sql`select hem.rollup(${p[0].start}, ${p[p.length - 1].end})`;
    }
    state.price_back = prevDay(day);
  }
}

export async function tick(now = new Date()) {
  if (!(await lock())) return { ok: true, skipped: "körs redan" };
  const { cfg: raw, settings, state } = await loadAll();
  const cfg = effectiveConfig(raw, settings);
  const sec = await loadSecrets();
  const errors: Record<string, string> = {};
  const l = L.local(now);
  const dry = cfg.dry_run;

  // 1. Priser och väder: var 15:e minut eller om planen saknas
  const replan = !state.prices_at || now.getTime() - Date.parse(state.prices_at) > 15 * 60e3 || l.mi % 15 === 0;
  if (replan) {
    try {
      const p = await fetchPrices(cfg.area, now);
      if (p.length) {
        await sql`insert into hem.prices ${sql(p.map((s) => ({ area: cfg.area, start: s.start, end: s.end, sek_per_kwh: s.sek })))}
                  on conflict (area, start) do update set sek_per_kwh = excluded.sek_per_kwh, "end" = excluded."end"`;
      }
      state.prices_at = now.toISOString();
    } catch (e) { errors.elpriser = String(e); }
    try {
      const f = await fetchSmhi(cfg.lat, cfg.lon);
      state.forecast = f.slice(0, 72).map((w) => ({ time: w.time.toISOString(), temp: w.temp }));
    } catch (e) { errors.smhi = String(e); }
  }
  await updateCars(sec, state, now, errors);
  const carFor = L.matchCars(cfg.chargers, state.cars ?? []);
  state.car_match = Object.fromEntries(Object.entries(carFor).map(([k, v]) => [k, v?.id ?? null]));
  const need = L.energyNeeds(cfg.chargers, settings, carFor, now);
  const prices = await loadPrices(cfg.area, new Date(now.getTime() - 3600e3));
  const forecast: L.WeatherPoint[] = (state.forecast ?? []).map((w: any) => ({ time: new Date(w.time), temp: w.temp }));
  const slotMin = prices.length ? (prices[0].end.getTime() - prices[0].start.getTime()) / 60e3 : 60;
  state.plans = L.planChargingAll(cfg.chargers, prices, cfg.tariff, now, cfg.charging_capacity_kw, settings.priority, need);
  state.heat_plan = L.planHeat(cfg.heatpump, prices, forecast, cfg.tariff, now);

  // 2. Pulse: en mätning per minut
  let live: L.ChargerState[] | null = null;
  if (sec.tibber_token) {
    try {
      if (state.tibber_token_len !== sec.tibber_token.length) { state.tibber_home = null; state.tibber_token_len = sec.tibber_token.length; }
      const homeId = sec.tibber_home_id || (state.tibber_home ??= await fetchHomeId(sec.tibber_token));
      const r = await fetchLive(sec.tibber_token, homeId);
      const minute = new Date(Math.floor(now.getTime() / 60e3) * 60e3);
      await sql`insert into hem.power values (${minute}, ${r.power_w}, ${r.currents[0]}, ${r.currents[1]}, ${r.currents[2]}, ${r.acc_day_kwh}, ${r.acc_hour_kwh})
                on conflict (minute) do nothing`;
      // energi sedan förra mätningen, räknat på dygnets ackumulerade förbrukning
      if (r.acc_day_kwh != null) {
        const delta = state.last_day === l.date && state.last_acc_day != null ? Math.max(0, r.acc_day_kwh - state.last_acc_day) : 0;
        state.last_acc_day = r.acc_day_kwh; state.last_day = l.date;
        if (delta > 0) {
          const q = L.periodStart(now, 15);
          const price = prices.find((p) => p.start <= q && q < p.end)?.sek ?? null;
          await sql`insert into hem.energy (start, kwh, sek_per_kwh, cost_sek) values (${q}, ${delta}, ${price}, ${price == null ? null : delta * price})
                    on conflict (start) do update set kwh = hem.energy.kwh + excluded.kwh,
                    sek_per_kwh = coalesce(excluded.sek_per_kwh, hem.energy.sek_per_kwh),
                    cost_sek = (hem.energy.kwh + excluded.kwh) * coalesce(excluded.sek_per_kwh, hem.energy.sek_per_kwh)`;
        }
      }
      state.live = { ts: r.timestamp.toISOString(), power_w: r.power_w, currents: r.currents, acc_hour_kwh: r.acc_hour_kwh };
      live = [];
    } catch (e) { errors.pulse = String(e); }
  } else errors.pulse = "Tibber-token saknas";

  // 2b. Solceller (SAJ Elekeeper) var 5:e minut
  if (sec.saj_user && sec.saj_password && (l.mi % 5 === 0 || !state.solar)) {
    const saj = new Saj(sec.saj_user, sec.saj_password, state.saj ?? null);
    try {
      const s = await saj.solarNow();
      const ts = new Date(Math.floor(now.getTime() / 60e3) * 60e3);
      await sql`insert into hem.solar values (${ts}, ${s.pv_w}, ${s.today_kwh}, ${s.today_export_kwh}) on conflict (ts) do nothing`;
      state.solar = { ts: ts.toISOString(), pv_w: s.pv_w, today_kwh: s.today_kwh };
    } catch (e) { errors.sol = String(e); }
    state.saj = saj.s;
  } else if (!sec.saj_user) { state.solar = null; state.saj = null; }

  // 3. Effekttoppar och aktuell period
  const periods = await periodsThisMonth(cfg.tariff, now);
  const month = l.date.slice(0, 7);
  const peaks = L.monthPeaks(cfg.tariff, periods.filter((p) => p.start.getTime() + cfg.tariff.measure_minutes * 60e3 <= now.getTime()), month);
  const target = L.effectiveTarget(cfg.tariff, peaks);
  const ps = L.periodStart(now, cfg.tariff.measure_minutes);
  const [{ used }] = await sql`select coalesce(sum(kwh), 0) as used from hem.energy where start >= ${ps}`;
  const elapsed = (now.getTime() - ps.getTime()) / 3600e3, total = cfg.tariff.measure_minutes / 60;
  const periodCounts = L.counts(cfg.tariff, ps);
  state.period = { counts: periodCounts, used_kwh: Number(used), elapsed_h: elapsed, remaining_h: total - elapsed };
  state.month_peaks = peaks; state.target_kw = target;

  // 4. Laddning. Laddarnas status läses varje körning (även i testläge, det är bara läsning).
  const devs: Record<string, Zaptec | ChargeAmps | null> = {};
  for (const c of cfg.chargers) {
    devs[c.name] = c.type === "zaptec"
      ? (sec.zaptec_user && sec.zaptec_password ? new Zaptec(sec.zaptec_user, sec.zaptec_password, c.id) : null)
      : (sec.chargeamps_user && sec.chargeamps_password && sec.chargeamps_api_key
        ? new ChargeAmps(sec.chargeamps_user, sec.chargeamps_password, sec.chargeamps_api_key, c.id, c.connector ?? 1) : null);
  }
  state.charger_status ??= {};
  await Promise.all(cfg.chargers.map(async (c) => {
    const d = devs[c.name];
    if (!d) return;
    try { state.charger_status[c.name] = await d.status(); }
    catch (e) { errors[`${c.name} status`] = String(e); }
  }));
  state.sent ??= {};
  const mode = (n: string) => settings.charger_mode?.[n] ?? "auto";
  const wants = (n: string) => mode(n) !== "auto" ? mode(n) === "on" : L.planActive(state.plans[n], now, slotMin);
  const cs: L.ChargerState[] = cfg.chargers.map((c) => ({ name: c.name, phases: c.phases, min_a: c.min_a, max_a: c.max_a,
    priority: c.name === settings.priority ? 0 : c.priority, wants: wants(c.name), current_a: state.sent[c.name]?.a ?? 0 }));
  let alloc: Record<string, number>;
  if (live && state.live) {
    const chargersW = cs.reduce((s, c) => s + c.current_a * L.VOLT * c.phases, 0);
    const budget = L.chargerBudgetW({ counts: periodCounts, target_kw: target, used_kwh: Number(used), elapsed_h: elapsed,
      remaining_h: total - elapsed, house_w: state.live.power_w, chargers_w: chargersW });
    const minW = Math.min(...cfg.chargers.map((c) => c.min_a * L.VOLT * c.phases));
    state.peak_tight = budget != null && budget < minW;
    const fuse = L.fuseHeadroomA(cfg.tariff.main_fuse_a, state.live.currents, cs.reduce((s, c) => s + c.current_a, 0));
    alloc = L.allocate(cs, budget, fuse);
  } else {
    state.peak_tight = false;
    alloc = Object.fromEntries(cs.map((c) => [c.name, c.wants ? c.min_a : 0]));
  }
  state.allocation = alloc;
  for (const c of cfg.chargers) {
    const amps = alloc[c.name], prev = state.sent[c.name];
    if (prev && prev.a === amps) continue;
    const lowering = prev && amps < prev.a;
    if (prev && !lowering && now.getTime() - Date.parse(prev.ts) < WRITE_INTERVAL_MS) continue;
    const why = lowering && cs.find((x) => x.name === c.name)!.wants ? "Effektvakten sänkte för att hålla effekttaket"
      : ({ on: "Du valde Ladda nu", off: "Du valde Stoppa" } as Record<string, string>)[mode(c.name)] ?? (amps ? "Enligt planen (billig el)" : "Planen är klar eller dyr period");
    try {
      if (!dry) {
        const d = devs[c.name];
        if (!d) throw new Error(c.type === "zaptec" ? "Zaptec-inloggning saknas" : "Charge Amps-inloggning saknas");
        if (d instanceof Zaptec) await d.setCurrent(amps, (prev?.a ?? 0) === 0);
        else await d.setCurrent(amps);
      }
      state.sent[c.name] = { a: amps, ts: now.toISOString() };
      await logEvent(c.name, "laddström A", amps, (dry ? "Testläge: " : "") + why);
    } catch (e) { errors[c.name] = String(e); }
  }

  // 5. Värmepump och elpatron var 5:e minut
  if (l.mi % 5 === 0 || !state.heat) {
    let hpDev: MyUplink | null = null;
    if (sec.myuplink_client_id && sec.myuplink_client_secret) {
      hpDev = new MyUplink(sec.myuplink_client_id, sec.myuplink_client_secret, cfg.heatpump.device_id);
      try {
        const pts = await hpDev.points();
        const p = pts.find((x) => String(x.parameterId) === cfg.heatpump.indoor_temp_param);
        if (p) state.indoor_c = Number(p.value);
      } catch (e) { errors.innetemp = String(e); }
    }
    const d = L.heatDecision(cfg.heatpump, L.heatStepNow(state.heat_plan, now), state.indoor_c ?? null,
      settings.heat_mode ?? "auto", settings.addition_mode ?? "auto", state.peak_tight);
    state.heat = d;
    try {
      if (d.offset !== state.sent_offset) {
        if (hpDev && !dry) await hpDev.setPoint(cfg.heatpump.offset_param, d.offset);
        state.sent_offset = d.offset;
        await logEvent("värmepump", "förskjutning", d.offset, (dry || !hpDev ? "Testläge: " : "") + d.reason);
      }
      if (cfg.heatpump.addition_param && d.addition_on !== state.sent_addition) {
        const v = d.addition_on ? cfg.heatpump.addition_on_value : cfg.heatpump.addition_off_value;
        if (hpDev && !dry) await hpDev.setPoint(cfg.heatpump.addition_param, v);
        state.sent_addition = d.addition_on;
        await logEvent("elpatron", d.addition_on ? "tillåten" : "blockerad", v, (dry ? "Testläge: " : "") + d.reason);
      }
    } catch (e) { errors.nibe = String(e); }
  }

  // 6. Historik: Tibbers mätardata och äldre spotpriser, en bit per körning
  try { await historyStep(state, sec.tibber_token, sec.tibber_home_id || state.tibber_home, cfg.area, now); }
  catch (e) { errors.historik = String(e); }

  state.errors = errors;
  state.tick_at = now.toISOString();
  state.lock_until = null;
  await saveState(state);
  return { ok: true, errors };
}

Deno.serve(async (req) => {
  const key = req.headers.get("x-hem-key") ?? "";
  if (!key || key !== await cronKey()) return new Response("nej", { status: 401 });
  try {
    return Response.json(await tick());
  } catch (e) {
    console.error(e);
    return Response.json({ ok: false, error: String(e) }, { status: 500 });
  }
});
