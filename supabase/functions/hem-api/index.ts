// hem-api: appens API. Kräver inloggning med Supabase Auth och att användaren finns i hem.members.
import * as L from "../_shared/logic.ts";
import { fetchHomeId, fetchLive } from "../_shared/sources.ts";
import { cronKey, effectiveConfig, getSecret, loadAll, loadSecrets, saveSettings, SECRET_NAMES, type SecretName, setSecret, sql } from "../_shared/db.ts";
import { authorizeUrl, exchangeCode, randomToken } from "../_shared/vehicles.ts";

const URL_ = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (b: unknown, status = 200) => Response.json(b, { status, headers: CORS });
const r2 = (v: number) => Math.round(v * 100) / 100;
/** Adressen Tibber skickar tillbaka till efter inloggning. Läggs in som redirect URI i Tibber-klienten. */
const TIBBER_REDIRECT = `${URL_}/functions/v1/hem-api/tibber/callback`;

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }

/** Kontrollerar token mot Supabase Auth och att användaren är medlem. */
async function member(req: Request): Promise<string> {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw new HttpError(401, "Logga in först");
  const r = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: ANON, Authorization: auth } });
  if (!r.ok) throw new HttpError(401, "Inloggningen har gått ut");
  const id = (await r.json()).id as string;
  const [m] = await sql`select 1 from hem.members where user_id = ${id}`;
  if (!m) throw new HttpError(403, "Kontot har inte tillgång till hemstyrningen");
  return id;
}

/** Startar en styrningskörning direkt (t.ex. efter knapptryck), utan att vänta på svaret. */
function kick() {
  const p = cronKey().then((key) => fetch(`${URL_}/functions/v1/hem-tick`, { method: "POST", headers: { "x-hem-key": key } }))
    .then((r) => r.body?.cancel()).catch((e) => console.error("kick", e));
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime?.waitUntil?.(p);
}

async function history(now: Date, days: number) {
  const l = L.local(now);
  const since = L.fromLocal(l.y, l.mo, l.d - (days - 1), 0, 0);
  const monthStart = L.fromLocal(l.y, l.mo, 1, 0, 0);
  const daily = await sql`
    select to_char(start at time zone ${L.TZ}, 'YYYY-MM-DD') as day, sum(kwh) as kwh, sum(cost_sek) as cost, max(kwh) * 4 as max_kw
    from hem.energy where start >= ${since} group by day order by day`;
  const [m] = await sql`select coalesce(sum(kwh), 0) as kwh, coalesce(sum(cost_sek), 0) as cost from hem.energy where start >= ${monthStart}`;
  return {
    daily: daily.map((d) => ({ day: d.day, kwh: r2(Number(d.kwh)), cost_sek: r2(Number(d.cost ?? 0)), max_kw: r2(Number(d.max_kw)) })),
    month_kwh: Math.round(Number(m.kwh) * 10) / 10,
    month_cost_sek: Math.round(Number(m.cost)),
  };
}

const n2 = (v: unknown) => (v == null ? null : Math.round(Number(v) * 1000) / 1000);

/** Besparing av att flytta förbrukning: samma kWh till periodens snittpris minus faktisk spotkostnad. */
function saving(r: Record<string, unknown>) {
  if (r.kwh_p == null || r.spot_k == null || r.cost_p == null) return { saving_sek: null, saving_pct: null };
  const flat = Number(r.kwh_p) * Number(r.spot_k), sav = flat - Number(r.cost_p);
  return { saving_sek: n2(sav), saving_pct: flat > 0 ? n2(sav / flat * 100) : null };
}

async function totals(from: Date, to: Date) {
  const [t] = await sql`select sum(kwh) as kwh, sum(cost_sek) as cost, sum(tibber_cost_sek) as tcost,
      sum(solar_kwh) as solar, sum(export_kwh) as export, avg(spot_sek_per_kwh) as spot, max(max_w) as max_w,
      max(kwh) as max_hour_kwh, count(kwh) as hours, sum(kwh) filter (where spot_sek_per_kwh is not null) as kwh_p,
      sum(kwh * spot_sek_per_kwh) as cost_p, avg(spot_sek_per_kwh) filter (where kwh is not null) as spot_k
    from hem.hourly where hour >= ${from} and hour < ${to}`;
  const kwh = n2(t.kwh), cost = n2(t.cost);
  return { kwh, cost_sek: cost, tibber_cost_sek: n2(t.tcost), solar_kwh: n2(t.solar), export_kwh: n2(t.export),
    spot_avg: n2(t.spot), paid_avg: kwh && cost != null ? n2(cost / kwh) : null,
    max_kw: t.max_w == null ? null : n2(Number(t.max_w) / 1000), max_hour_kw: n2(t.max_hour_kwh), hours: Number(t.hours), ...saving(t) };
}

/** Summering för dag, vecka, månad, kvartal, halvår eller år, uppdelad för grafen. */
async function periodHistory(unit: string, day: string) {
  if (!L.PERIOD_UNITS.includes(unit as L.PeriodUnit)) throw new HttpError(400, "Okänd period");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new HttpError(400, "Ogiltigt datum");
  const p = L.period(unit as L.PeriodUnit, day), ly = L.yearBefore(p);
  const rows = await sql`select to_char(date_trunc(${p.bucket}, hour at time zone ${L.TZ}), 'YYYY-MM-DD"T"HH24:MI') as b,
      sum(kwh) as kwh, sum(cost_sek) as cost, sum(solar_kwh) as solar, sum(export_kwh) as export,
      avg(spot_sek_per_kwh) as spot, max(max_w) as max_w, sum(kwh) filter (where spot_sek_per_kwh is not null) as kwh_p,
      sum(kwh * spot_sek_per_kwh) as cost_p, avg(spot_sek_per_kwh) filter (where kwh is not null) as spot_k
    from hem.hourly where hour >= ${p.from} and hour < ${p.to} group by 1 order by 1`;
  const [f] = await sql`select min(hour) as h from hem.hourly where kwh is not null or spot_sek_per_kwh is not null or solar_kwh is not null`;
  return {
    unit: p.unit, start: p.start, prev: p.prev, next: p.next, bucket: p.bucket, from: p.from, to: p.to,
    first_day: f?.h ? L.local(new Date(f.h)).date : null,
    totals: await totals(p.from, p.to),
    last_year: { start: ly.start, ...(await totals(ly.from, ly.to)) },
    buckets: rows.map((r) => ({ t: r.b, kwh: n2(r.kwh), cost_sek: n2(r.cost), solar_kwh: n2(r.solar), export_kwh: n2(r.export),
      spot: n2(r.spot), max_kw: r.max_w == null ? null : n2(Number(r.max_w) / 1000), ...saving(r) })),
  };
}

async function events(limit: number) {
  return await sql`select ts, device, action, value, reason from hem.events order by ts desc limit ${limit}`;
}

async function status() {
  const now = new Date();
  const { cfg: raw, settings: st, state: s } = await loadAll();
  const cfg = effectiveConfig(raw, st);
  const prices = await sql`select start, "end", sek_per_kwh from hem.prices where area = ${cfg.area} and "end" > ${now} order by start`;
  const priceNow = prices.find((p) => new Date(p.start) <= now)?.sek_per_kwh ?? null;
  const forecast: L.WeatherPoint[] = (s.forecast ?? []).map((w: { time: string; temp: number }) => ({ time: new Date(w.time), temp: w.temp }));
  const peaks: number[] = s.month_peaks ?? [];
  const peakAvg = peaks.length ? peaks.reduce((a, b) => a + b, 0) / peaks.length : 0;
  const p = s.period ?? {};
  const fresh = s.live && now.getTime() - Date.parse(s.live.ts) < 5 * 60e3;
  const h = await history(now, 7);
  const sec = await loadSecrets();
  const linked = !!(await getSecret("tibber_tokens"));
  const cars: L.Car[] = s.cars ?? [];
  const carFor = L.matchCars(cfg.chargers, cars);
  const need = L.energyNeeds(cfg.chargers, st, carFor, now);
  return {
    time: now.toISOString(),
    dry_run: cfg.dry_run,
    area: cfg.area,
    tick_at: s.tick_at ?? null,
    power_w: fresh ? s.live.power_w : null,
    phase_currents: fresh ? s.live.currents : null,
    solar: s.solar && now.getTime() - Date.parse(s.solar.ts) < 20 * 60e3 ? s.solar : null,
    history_import: { tibber: s.tibber_back ?? null, prices: s.price_back ?? null },
    price_now: priceNow == null ? null : Number(priceNow),
    period: {
      counts: p.counts ?? false,
      used_kwh: r2(p.used_kwh ?? 0),
      projected_kw: p.elapsed_h > 0.01 ? r2(p.used_kwh / p.elapsed_h) : null,
      remaining_min: Math.round((p.remaining_h ?? 0) * 60),
    },
    peak_tight: !!s.peak_tight,
    target_kw: s.target_kw ?? cfg.tariff.target_kw,
    month_peaks_kw: peaks.map(r2),
    month_peak_avg_kw: r2(peakAvg),
    est_power_fee_sek: Math.round(peakAvg * cfg.tariff.price_per_kw),
    prices: prices.map((x) => ({ start: new Date(x.start).toISOString(), sek: Number(x.sek_per_kwh) })),
    temps: forecast.slice(0, 48).map((w) => ({ time: w.time.toISOString(), c: w.temp })),
    outdoor_c: L.tempAt(forecast, now),
    priority: st.priority ?? null,
    chargers: Object.fromEntries(cfg.chargers.map((c) => {
      const plan: L.ChargePlan | undefined = s.plans?.[c.name];
      return [c.name, {
        car: c.car ?? c.name,
        type: c.type,
        charger: s.charger_status?.[c.name] && now.getTime() - Date.parse(s.charger_status[c.name].ts) < 10 * 60e3 ? s.charger_status[c.name] : null,
        mode: st.charger_mode?.[c.name] ?? "auto",
        allocated_a: s.allocation?.[c.name] ?? null,
        phases: c.phases,
        energy_kwh: st.energy_kwh?.[c.name] ?? c.energy_kwh,
        need_kwh: need[c.name],
        vehicle: carFor[c.name] ? { name: carFor[c.name]!.name || `${carFor[c.name]!.brand} ${carFor[c.name]!.model}`.trim(),
          soc: carFor[c.name]!.soc, range_km: carFor[c.name]!.range_km, plug: carFor[c.name]!.plug,
          charging: carFor[c.name]!.charging, ts: carFor[c.name]!.ts } : null,
        target_soc: st.target_soc?.[c.name] ?? 80,
        battery_kwh: L.batteryKwh(c, carFor[c.name]),
        ready_by: c.ready_by,
        planned_kw: plan?.kw ?? {},
        planned_kwh: plan?.energy_kwh ?? 0,
        deadline: plan?.deadline ?? null,
      }];
    })),
    heat: {
      mode: st.heat_mode ?? "auto",
      offset: s.heat?.offset ?? 0,
      reason: s.heat?.reason ?? "Väntar på första körningen",
      safety: !!s.heat?.safety,
      indoor_c: s.indoor_c ?? null,
      min_indoor_c: cfg.heatpump.min_indoor_c,
      max_indoor_c: cfg.heatpump.max_indoor_c,
      addition_mode: st.addition_mode ?? "auto",
      addition_on: !!s.heat?.addition_on,
      addition_controlled: !!cfg.heatpump.addition_param,
      plan: (s.heat_plan ?? []).map((x: L.HeatStep) => ({ start: x.start, offset: x.offset })),
    },
    history: { ...h, events: await events(8) },
    errors: s.errors ?? {},
    secrets: Object.fromEntries(SECRET_NAMES.map((n) => [n, !!sec[n]])),
    tibber_cars: { linked, redirect_uri: TIBBER_REDIRECT, error: s.cars_error ?? null, updated_at: s.cars_at ?? null,
      cars: cars.map((c) => ({ id: c.id, name: c.name || `${c.brand} ${c.model}`.trim(), brand: c.brand, model: c.model, soc: c.soc })) },
    config: {
      target_kw: raw.tariff.target_kw, main_fuse_a: raw.tariff.main_fuse_a, price_per_kw: raw.tariff.price_per_kw,
      charging_capacity_kw: raw.charging_capacity_kw,
      chargers: raw.chargers.map((c) => ({ name: c.name, car: c.car ?? c.name, id: c.id ?? "", vehicle: c.vehicle ?? "", battery_kwh: c.battery_kwh ?? null })),
      heatpump: { device_id: raw.heatpump.device_id ?? "", offset_param: raw.heatpump.offset_param,
        indoor_temp_param: raw.heatpump.indoor_temp_param, addition_param: raw.heatpump.addition_param },
    },
  };
}

async function chat(limit: number) {
  const rows = await sql`select id, ts, author, text, status, link from hem.chat order by id desc limit ${limit}`;
  return rows.reverse().map((r) => ({ id: Number(r.id), ts: new Date(r.ts).toISOString(), author: r.author,
    text: r.text, status: r.status, link: r.link }));
}

async function addChat(userId: string, data: Record<string, unknown>) {
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (!text) throw new HttpError(400, "Skriv något först");
  if (text.length > 4000) throw new HttpError(400, "Meddelandet är för långt (max 4000 tecken)");
  const [{ n }] = await sql`select count(*)::int as n from hem.chat where author = 'user' and ts > now() - interval '1 hour'`;
  if (n >= 30) throw new HttpError(429, "Många meddelanden på kort tid. Vänta en stund.");
  await sql`insert into hem.chat (author, text, user_id, status) values ('user', ${text}, ${userId}, 'ny')`;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

async function updateSettings(data: Record<string, unknown>) {
  const { cfg, settings: s } = await loadAll();
  const names = new Set(cfg.chargers.map((c) => c.name));
  const obj = (v: unknown) => (v && typeof v === "object" ? v as Record<string, unknown> : {});
  if ("priority" in data) s.priority = names.has(String(data.priority)) ? String(data.priority) : null;
  for (const [n, m] of Object.entries(obj(data.charger_mode))) {
    if (names.has(n) && ["auto", "on", "off"].includes(String(m))) (s.charger_mode ??= {})[n] = m as "auto";
  }
  for (const [n, v] of Object.entries(obj(data.energy_kwh))) {
    const x = Number(v);
    if (names.has(n) && Number.isFinite(x)) (s.energy_kwh ??= {})[n] = Math.max(0, Math.min(100, x));
  }
  for (const [n, v] of Object.entries(obj(data.ready_by))) {
    if (!names.has(n)) continue;
    if (!HHMM.test(String(v))) throw new HttpError(400, "Klockslag ska skrivas som TT:MM");
    (s.ready_by ??= {})[n] = String(v);
  }
  for (const [n, v] of Object.entries(obj(data.target_soc))) {
    const x = Number(v);
    if (names.has(n) && Number.isFinite(x)) (s.target_soc ??= {})[n] = Math.round(Math.max(20, Math.min(100, x)));
  }
  if (["auto", "komfort"].includes(String(data.heat_mode))) s.heat_mode = data.heat_mode as "auto";
  if (["auto", "on", "off"].includes(String(data.addition_mode))) s.addition_mode = data.addition_mode as "auto";
  if ("min_indoor_c" in data) {
    const x = Number(data.min_indoor_c);
    if (!Number.isFinite(x)) throw new HttpError(400, "Ogiltig temperatur");
    s.min_indoor_c = Math.max(15, Math.min(25, x));
  }
  await saveSettings(s);
}

/** Ändrar en begränsad del av konfigurationen: testläge, effekttak, säkring, enhets-id och parametrar. */
async function updateConfig(data: Record<string, unknown>) {
  const { cfg } = await loadAll();
  if (typeof data.dry_run === "boolean") cfg.dry_run = data.dry_run;
  const num = (v: unknown, lo: number, hi: number) => {
    const x = Number(v);
    if (!Number.isFinite(x) || x < lo || x > hi) throw new HttpError(400, `Värdet ska vara mellan ${lo} och ${hi}`);
    return x;
  };
  const t = (data.tariff ?? {}) as Record<string, unknown>;
  if (t.target_kw != null) cfg.tariff.target_kw = num(t.target_kw, 1, 50);
  if (t.main_fuse_a != null) cfg.tariff.main_fuse_a = num(t.main_fuse_a, 10, 100);
  if (t.price_per_kw != null) cfg.tariff.price_per_kw = num(t.price_per_kw, 0, 500);
  if (data.charging_capacity_kw != null) cfg.charging_capacity_kw = num(data.charging_capacity_kw, 1, 44);
  for (const c of (Array.isArray(data.chargers) ? data.chargers : []) as Record<string, unknown>[]) {
    const ch = cfg.chargers.find((x) => x.name === c.name);
    if (!ch) continue;
    if (typeof c.id === "string") ch.id = c.id.trim().slice(0, 100);
    if (typeof c.car === "string") ch.car = c.car.trim().slice(0, 40);
    if (c.max_a != null) ch.max_a = num(c.max_a, 6, 32);
    if (typeof c.vehicle === "string") ch.vehicle = c.vehicle.trim().slice(0, 100);
    if (c.battery_kwh === null || c.battery_kwh === "") delete ch.battery_kwh;
    else if (c.battery_kwh != null) ch.battery_kwh = num(c.battery_kwh, 10, 200);
  }
  const hp = (data.heatpump ?? {}) as Record<string, unknown>;
  for (const k of ["device_id", "offset_param", "indoor_temp_param", "addition_param"] as const) {
    if (typeof hp[k] === "string") cfg.heatpump[k] = String(hp[k]).trim().slice(0, 100);
  }
  if (hp.max_indoor_c != null) cfg.heatpump.max_indoor_c = num(hp.max_indoor_c, 18, 28);
  await sql`update hem.config set data = ${sql.json(cfg as never)}, updated_at = now() where id = 1`;
}

const EXPORTS: Record<string, [string, string]> = {
  prices: ["start", `area, start, "end", sek_per_kwh`],
  power: ["minute", "minute, power_w, l1_a, l2_a, l3_a, acc_day_kwh, acc_hour_kwh"],
  energy: ["start", "start, kwh, sek_per_kwh, cost_sek"],
  hourly: ["hour", "hour, kwh, cost_sek, tibber_cost_sek, spot_sek_per_kwh, max_w, avg_w, solar_kwh, export_kwh, src"],
  solar: ["ts", "ts, pv_w, today_kwh, today_export_kwh"],
  events: ["ts", "ts, device, action, value, reason"],
};

/** Steg 1: appen ber om en inloggningslänk till Tibber. Tillfällig nyckel sparas i Vault i 15 minuter. */
async function tibberConnect(data: Record<string, unknown>) {
  const sec = await loadSecrets();
  if (!sec.tibber_client_id || !sec.tibber_client_secret) throw new HttpError(400, "Spara klient-id och klienthemlighet först");
  const ret = String(data.return_to ?? "");
  if (!/^https:\/\/[^\s]+$/.test(ret)) throw new HttpError(400, "Ogiltig returadress");
  const state = randomToken(24), verifier = randomToken(48);
  await setSecret("tibber_oauth", JSON.stringify({ state, verifier, return_to: ret, exp: Date.now() + 15 * 60e3 }));
  return { url: await authorizeUrl(sec.tibber_client_id, TIBBER_REDIRECT, state, verifier), redirect_uri: TIBBER_REDIRECT };
}

/** Steg 2: Tibber skickar tillbaka användaren hit (utan Supabase-inloggning). Kontrolleras med state. */
async function tibberCallback(u: URL): Promise<Response> {
  const raw = await getSecret("tibber_oauth");
  const p = raw ? JSON.parse(raw) : null;
  const back = (r: string) => {
    const to = new URL(p.return_to);
    to.searchParams.set("tibber", r); to.hash = "installningar";
    return new Response(null, { status: 302, headers: { Location: to.toString() } });
  };
  if (!p || !p.state || u.searchParams.get("state") !== p.state || Date.now() > p.exp) {
    return new Response("Länken har gått ut. Försök igen från appen.", { status: 400 });
  }
  await setSecret("tibber_oauth", JSON.stringify({}));  // engångs
  const code = u.searchParams.get("code");
  if (!code) return back("avbrutet");
  try {
    const sec = await loadSecrets();
    const t = await exchangeCode(sec.tibber_client_id!, sec.tibber_client_secret!, code, TIBBER_REDIRECT, p.verifier);
    await setSecret("tibber_tokens", JSON.stringify(t));
    await sql`update hem.state set data = data || '{"cars_force": true}'::jsonb where id = 1`;
    kick();
    return back("ok");
  } catch (e) {
    console.error("tibber callback", e);
    return back("fel");
  }
}

async function exportCsv(table: string, from: string, to: string): Promise<string> {
  const e = EXPORTS[table];
  if (!e) throw new HttpError(404, "Okänd tabell");
  const start = new Date(from), end = new Date(to);
  if (isNaN(+start) || isNaN(+end)) throw new HttpError(400, "Ogiltigt datum");
  const [key, cols] = e;
  const rows = await sql.unsafe(`select ${cols} from hem.${table} where ${key} >= $1 and ${key} < $2 order by ${key}`, [start, end]);
  const head = cols.split(",").map((c) => c.trim().replaceAll('"', ""));
  const cell = (v: unknown) => {
    if (v == null) return "";
    if (v instanceof Date) return v.toISOString();
    if (typeof v === "number") return String(v).replace(".", ",");
    const s = String(v);
    return /[;"\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return "﻿" + [head.join(";"), ...rows.map((r) => head.map((h) => cell(r[h])).join(";"))].join("\r\n") + "\r\n";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const u = new URL(req.url);
    const path = u.pathname.replace(/^.*\/hem-api/, "") || "/";
    if (req.method === "GET" && path === "/tibber/callback") return await tibberCallback(u);
    const userId = await member(req);
    const body = async () => {
      try { return await req.json() as Record<string, unknown>; } catch { throw new HttpError(400, "Ogiltig JSON"); }
    };

    if (req.method === "GET" && path === "/status") return json(await status());
    if (req.method === "POST" && path === "/settings") { await updateSettings(await body()); kick(); return json({ ok: true }); }
    if (req.method === "POST" && path === "/config") { await updateConfig(await body()); kick(); return json({ ok: true }); }
    if (req.method === "POST" && path === "/replan") {
      await sql`update hem.state set data = data - 'prices_at' where id = 1`;
      kick();
      return json({ ok: true });
    }
    if (req.method === "GET" && path === "/live") {
      const sec = await loadSecrets();
      if (!sec.tibber_token) throw new HttpError(400, "Tibber-token saknas");
      const [st] = await sql`select data->>'tibber_home' as h from hem.state where id = 1`;
      const homeId = sec.tibber_home_id || st?.h || await fetchHomeId(sec.tibber_token);
      const r = await fetchLive(sec.tibber_token, homeId, 12000);
      const { cfg } = await loadAll();
      return json({ ts: r.timestamp.toISOString(), power_w: r.power_w, currents: r.currents,
        acc_hour_kwh: r.acc_hour_kwh, acc_day_kwh: r.acc_day_kwh, main_fuse_a: cfg.tariff.main_fuse_a });
    }
    if (req.method === "GET" && path === "/history") {
      const days = Math.max(1, Math.min(400, Number(u.searchParams.get("days") ?? 30)));
      const now = new Date();
      const q = await sql`select start, kwh, sek_per_kwh, cost_sek from hem.energy where start >= ${new Date(now.getTime() - 86400e3)} order by start`;
      return json({ ...(await history(now, days)), quarters: q, events: await events(100) });
    }
    if (req.method === "GET" && path === "/period") {
      return json(await periodHistory(u.searchParams.get("unit") ?? "month", u.searchParams.get("date") ?? L.local(new Date()).date));
    }
    if (req.method === "GET" && path === "/power") {
      const rows = await sql`select minute, power_w, l1_a, l2_a, l3_a from hem.power where minute >= now() - interval '60 minutes' order by minute`;
      return json(rows.map((r) => ({ t: new Date(r.minute).toISOString(), w: r.power_w, a: [r.l1_a, r.l2_a, r.l3_a] })));
    }
    if (req.method === "POST" && path === "/tibber/connect") return json(await tibberConnect(await body()));
    if (req.method === "POST" && path === "/tibber/refresh") {
      await sql`update hem.state set data = data || '{"cars_force": true}'::jsonb where id = 1`;
      kick();
      return json({ ok: true });
    }
    if (req.method === "GET" && path === "/chat") return json(await chat(200));
    if (req.method === "POST" && path === "/chat") { await addChat(userId, await body()); return json(await chat(200)); }
    if (req.method === "GET" && path === "/secrets") {
      const sec = await loadSecrets();
      return json(Object.fromEntries(SECRET_NAMES.map((n) => [n, !!sec[n]])));
    }
    if (req.method === "POST" && path === "/secrets") {
      const b = await body();
      for (const [k, v] of Object.entries(b)) {
        if (!SECRET_NAMES.includes(k as SecretName)) throw new HttpError(400, `Okänt fält: ${k}`);
        if (typeof v !== "string" || !v.trim() || v.length > 4000) throw new HttpError(400, `Tomt värde: ${k}`);
      }
      for (const [k, v] of Object.entries(b)) await setSecret(k as SecretName, (v as string).trim());
      kick();
      return json({ ok: true });
    }
    const m = path.match(/^\/export\/(\w+)\.csv$/);
    if (req.method === "GET" && m) {
      const text = await exportCsv(m[1], u.searchParams.get("from") ?? "2000-01-01", u.searchParams.get("to") ?? "2100-01-01");
      return new Response(text, { headers: { ...CORS, "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${m[1]}.csv"` } });
    }
    return json({ error: "Finns inte" }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Något gick fel på servern" }, 500);
  }
});
