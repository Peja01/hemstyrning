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
  timestamp: Date; power_w: number; export_w: number; acc_day_kwh: number | null; acc_hour_kwh: number | null;
  currents: (number | null)[];
}
const UA = "hemstyrning/0.5";
const SUB = `subscription($homeId: ID!) { liveMeasurement(homeId: $homeId) {
  timestamp power powerProduction accumulatedConsumption accumulatedConsumptionLastHour currentL1 currentL2 currentL3 } }`;

export function parseLive(m: Record<string, unknown>): Live {
  const n = (v: unknown) => (v == null ? null : Number(v));
  return {
    timestamp: new Date(String(m.timestamp)), power_w: Number(m.power ?? 0), export_w: Number(m.powerProduction ?? 0),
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
