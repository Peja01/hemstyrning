// Datakällor: spotpris (elprisetjustnu.se), SMHI-prognos och Tibber Pulse (en mätning per anrop).
import { local, PriceSlot, WeatherPoint } from "./logic.ts";

export function parsePrices(payload: { SEK_per_kWh: number; time_start: string; time_end: string }[]): PriceSlot[] {
  return payload.map((p) => ({ start: new Date(p.time_start), end: new Date(p.time_end), sek: +p.SEK_per_kWh }));
}

export async function fetchPrices(area: string, now: Date): Promise<PriceSlot[]> {
  const out: PriceSlot[] = [];
  for (const add of [0, 1]) {
    const l = local(new Date(now.getTime() + add * 86400e3));
    const url = `https://www.elprisetjustnu.se/api/v1/prices/${l.y}/${String(l.mo).padStart(2, "0")}-${String(l.d).padStart(2, "0")}_${area}.json`;
    const r = await fetch(url);
    if (r.status === 404) continue; // morgondagens priser kommer ca 13:00
    if (!r.ok) throw new Error(`elpriser ${r.status}`);
    out.push(...parsePrices(await r.json()));
  }
  return out.sort((a, b) => a.start.getTime() - b.start.getTime());
}

export function parseSmhi(payload: { timeSeries?: { time: string; data: Record<string, number> }[] }): WeatherPoint[] {
  return (payload.timeSeries ?? []).filter((e) => e.data?.air_temperature != null)
    .map((e) => ({ time: new Date(e.time), temp: +e.data.air_temperature }));
}
export async function fetchSmhi(lat: number, lon: number): Promise<WeatherPoint[]> {
  const url = `https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1/geotype/point/lon/${lon.toFixed(6)}/lat/${lat.toFixed(6)}/data.json`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`SMHI ${r.status}`);
  return parseSmhi(await r.json());
}

export interface Live {
  timestamp: Date; power_w: number; acc_day_kwh: number | null; acc_hour_kwh: number | null;
  currents: (number | null)[];
}
const UA = "hemstyrning/0.5";
const SUB = `subscription($homeId: ID!) { liveMeasurement(homeId: $homeId) {
  timestamp power accumulatedConsumption accumulatedConsumptionLastHour currentL1 currentL2 currentL3 } }`;

export function parseLive(m: Record<string, unknown>): Live {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    timestamp: new Date(String(m.timestamp)), power_w: Number(m.power ?? 0),
    acc_day_kwh: n(m.accumulatedConsumption), acc_hour_kwh: n(m.accumulatedConsumptionLastHour),
    currents: [n(m.currentL1), n(m.currentL2), n(m.currentL3)],
  };
}

/** Första hemmet med Pulse på kontot (så att hem-id inte behöver anges). */
export async function fetchHomeId(token: string): Promise<string> {
  const r = await fetch("https://api.tibber.com/v1-beta/gql", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ query: "{ viewer { homes { id features { realTimeConsumptionEnabled } } } }" }),
  });
  if (!r.ok) throw new Error(`Tibber ${r.status}`);
  const homes: { id: string; features?: { realTimeConsumptionEnabled?: boolean } }[] = (await r.json()).data?.viewer?.homes ?? [];
  const h = homes.find((x) => x.features?.realTimeConsumptionEnabled) ?? homes[0];
  if (!h) throw new Error("Hittade inget hem på Tibber-kontot");
  return h.id;
}

/** Öppnar Tibbers websocket, väntar på första mätvärdet och stänger. */
export async function fetchLive(token: string, homeId: string, timeoutMs = 25000): Promise<Live> {
  const r = await fetch("https://api.tibber.com/v1-beta/gql", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ query: "{ viewer { websocketSubscriptionUrl } }" }),
  });
  if (!r.ok) throw new Error(`Tibber ${r.status}`);
  const url = (await r.json()).data.viewer.websocketSubscriptionUrl;
  return await new Promise<Live>((resolve, reject) => {
    const ws = new WebSocket(url, "graphql-transport-ws");
    const timer = setTimeout(() => { ws.close(); reject(new Error("Pulse svarade inte i tid")); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ type: "connection_init", payload: { token } }));
    ws.onmessage = (e) => {
      const msg = JSON.parse(String(e.data));
      if (msg.type === "connection_ack") {
        ws.send(JSON.stringify({ id: "1", type: "subscribe", payload: { query: SUB, variables: { homeId } } }));
      } else if (msg.type === "next") {
        clearTimeout(timer);
        try { ws.send(JSON.stringify({ id: "1", type: "complete" })); } catch { /* */ }
        ws.close();
        resolve(parseLive(msg.payload.data.liveMeasurement));
      } else if (msg.type === "error" || msg.type === "connection_error") {
        clearTimeout(timer); ws.close(); reject(new Error(`Tibber: ${JSON.stringify(msg.payload ?? msg)}`));
      }
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("Tibber websocket-fel")); };
  });
}

export interface TibberHour { from: Date; kwh: number | null; cost: number | null; export_kwh: number | null }
const HIST = `query($id: ID!, $before: String) { viewer { home(id: $id) {
  consumption(resolution: HOURLY, last: 744, before: $before) { nodes { from consumption cost } }
  production(resolution: HOURLY, last: 744, before: $before) { nodes { from production } } } } }`;

export function parseTibberHistory(home: any): TibberHour[] {
  const m = new Map<string, TibberHour>();
  const get = (f: string) => {
    const k = new Date(f).toISOString();
    if (!m.has(k)) m.set(k, { from: new Date(f), kwh: null, cost: null, export_kwh: null });
    return m.get(k)!;
  };
  for (const n of home?.consumption?.nodes ?? []) {
    if (n?.consumption == null) continue;
    const h = get(n.from); h.kwh = Number(n.consumption); h.cost = n.cost == null ? null : Number(n.cost);
  }
  for (const n of home?.production?.nodes ?? []) {
    if (n?.production == null) continue;
    get(n.from).export_kwh = Number(n.production);
  }
  return [...m.values()].sort((a, b) => a.from.getTime() - b.from.getTime());
}

/** Förbrukning (och såld el om hemmet har det) per timme från Tibber, upp till 31 dygn före `before`. */
export async function fetchTibberHistory(token: string, homeId: string, before?: Date): Promise<TibberHour[]> {
  const r = await fetch("https://api.tibber.com/v1-beta/gql", {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": UA },
    body: JSON.stringify({ query: HIST, variables: { id: homeId, before: before ? btoa(before.toISOString()) : null } }),
  });
  if (!r.ok) throw new Error(`Tibber ${r.status}`);
  const j = await r.json();
  const home = j.data?.viewer?.home;
  if (!home) throw new Error(`Tibber: ${JSON.stringify(j.errors ?? "inget hem").slice(0, 200)}`);
  return parseTibberHistory(home);
}

/** Spotpriser för ett enskilt dygn (YYYY-MM-DD). Tom lista om dygnet saknas. */
export async function fetchPricesDay(area: string, day: string): Promise<PriceSlot[]> {
  const [y, mo, d] = day.split("-");
  const r = await fetch(`https://www.elprisetjustnu.se/api/v1/prices/${y}/${mo}-${d}_${area}.json`);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error(`elpriser ${r.status}`);
  return parsePrices(await r.json());
}
