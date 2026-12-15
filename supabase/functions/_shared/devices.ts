// deno-lint-ignore-file no-explicit-any
// Enheter i molnet: Zaptec, Charge Amps och NIBE via myUplink.
// Tokens hålls bara under ett anrop (Edge Functions är tillståndslösa).

export interface Secrets { [k: string]: string | undefined }

/** Laddarens läge, samma för alla märken. */
export type ChargerMode = "ingen_bil" | "ansluten" | "laddar" | "klar" | "fel" | "offline" | "okand";
export interface ChargerStatus { mode: ChargerMode; power_w: number | null; session_kwh: number | null; ts: string }

/** Zaptec OperatingMode / tillstånd 710: 1 frånkopplad, 2 ansluten, 3 laddar, 5 klar. */
export function zaptecMode(op: number | null, online = true): ChargerMode {
  if (!online) return "offline";
  return ({ 1: "ingen_bil", 2: "ansluten", 3: "laddar", 5: "klar" } as Record<number, ChargerMode>)[op ?? 0] ?? "okand";
}
/** Charge Amps connector-status: Available, Connected, Charging, Finishing, SuspendedEV, Error ... */
export function chargeAmpsMode(status: string | undefined, online = true): ChargerMode {
  if (!online) return "offline";
  const s = (status ?? "").toLowerCase();
  if (s.includes("charging")) return "laddar";
  if (s.includes("available") || s.includes("disconnected")) return "ingen_bil";
  if (s.includes("finish") || s.includes("suspendedev")) return "klar";
  if (s.includes("connected") || s.includes("suspended") || s.includes("preparing")) return "ansluten";
  if (s.includes("error") || s.includes("fault")) return "fel";
  return "okand";
}

export class Zaptec {
  static API = "https://api.zaptec.com";
  private token = "";
  constructor(private user: string, private pw: string, private id = "") {}
  private async auth() {
    if (this.token) return { Authorization: `Bearer ${this.token}` };
    const r = await fetch(`${Zaptec.API}/oauth/token`, { method: "POST",
      body: new URLSearchParams({ grant_type: "password", username: this.user, password: this.pw }) });
    if (!r.ok) throw new Error(`Zaptec inloggning ${r.status}`);
    this.token = (await r.json()).access_token;
    return { Authorization: `Bearer ${this.token}` };
  }
  private async chargerId() {
    if (this.id) return this.id;
    const r = await fetch(`${Zaptec.API}/api/chargers`, { headers: await this.auth() });
    if (!r.ok) throw new Error(`Zaptec ${r.status}`);
    this.id = (await r.json()).Data[0].Id;
    return this.id;
  }
  async status(): Promise<ChargerStatus> {
    const id = await this.chargerId(), h = await this.auth();
    const l = await fetch(`${Zaptec.API}/api/chargers`, { headers: h });
    if (!l.ok) throw new Error(`Zaptec status ${l.status}`);
    const me = ((await l.json()).Data ?? []).find((x: any) => x.Id === id) ?? {};
    const r = await fetch(`${Zaptec.API}/api/chargers/${id}/state`, { headers: h });
    if (!r.ok) throw new Error(`Zaptec status ${r.status}`);
    const obs: { StateId: number; ValueAsString?: string }[] = await r.json();
    // 513 = laddeffekt (W), 553 = energi denna session (kWh), 710 = driftläge
    const v = (sid: number) => { const o = obs.find((x) => x.StateId === sid); const n = Number(o?.ValueAsString); return o && Number.isFinite(n) ? n : null; };
    return { mode: zaptecMode(me.OperatingMode ?? v(710), me.IsOnline !== false), power_w: v(513), session_kwh: v(553), ts: new Date().toISOString() };
  }
  async setCurrent(amps: number, wasPaused: boolean) {
    const id = await this.chargerId(), h = { ...(await this.auth()), "Content-Type": "application/json" };
    if (amps <= 0) {
      const r = await fetch(`${Zaptec.API}/api/chargers/${id}/sendCommand/506`, { method: "POST", headers: h });
      if (!r.ok) throw new Error(`Zaptec stopp ${r.status}`);
      return;
    }
    const r = await fetch(`${Zaptec.API}/api/chargers/${id}/update`, { method: "POST", headers: h, body: JSON.stringify({ maxChargeCurrent: amps }) });
    if (!r.ok) throw new Error(`Zaptec ström ${r.status}`);
    if (wasPaused) await fetch(`${Zaptec.API}/api/chargers/${id}/sendCommand/507`, { method: "POST", headers: h });
  }
}

export class ChargeAmps {
  static API = "https://eapi.charge.space/api/v5";
  private token = "";
  constructor(private email: string, private pw: string, private key: string, private cp = "", private conn = 1) {}
  private async auth() {
    if (!this.token) {
      const r = await fetch(`${ChargeAmps.API}/auth/login`, { method: "POST",
        headers: { apiKey: this.key, "Content-Type": "application/json" }, body: JSON.stringify({ email: this.email, password: this.pw }) });
      if (!r.ok) throw new Error(`Charge Amps inloggning ${r.status}`);
      this.token = (await r.json()).token;
    }
    return { apiKey: this.key, Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" };
  }
  private async cpId() {
    if (this.cp) return this.cp;
    const r = await fetch(`${ChargeAmps.API}/chargepoints/owned`, { headers: await this.auth() });
    if (!r.ok) throw new Error(`Charge Amps ${r.status}`);
    this.cp = (await r.json())[0].id;
    return this.cp;
  }
  async status(): Promise<ChargerStatus> {
    const cp = await this.cpId(), h = await this.auth();
    const r = await fetch(`${ChargeAmps.API}/chargepoints/${cp}/status`, { headers: h });
    if (!r.ok) throw new Error(`Charge Amps status ${r.status}`);
    const j = await r.json();
    const c = (j.connectorStatuses ?? []).find((x: any) => x.connectorId === this.conn) ?? j.connectorStatuses?.[0];
    const ms: { current: number; voltage: number }[] = c?.measurements ?? [];
    const power = ms.length ? Math.round(ms.reduce((a, m) => a + (Number(m.current) || 0) * (Number(m.voltage) || 0), 0)) : null;
    const online = String(j.status ?? "online").toLowerCase() !== "offline";
    return { mode: chargeAmpsMode(c?.status, online), power_w: power, session_kwh: c?.totalConsumptionKwh ?? null, ts: new Date().toISOString() };
  }
  async setCurrent(amps: number) {
    const cp = await this.cpId(), h = await this.auth();
    const url = `${ChargeAmps.API}/chargepoints/${cp}/connectors/${this.conn}/settings`;
    const g = await fetch(url, { headers: h });
    if (!g.ok) throw new Error(`Charge Amps ${g.status}`);
    const s = await g.json();
    s.mode = amps > 0 ? "On" : "Off";
    if (amps > 0) s.maxCurrent = amps;
    const p = await fetch(url, { method: "PUT", headers: h, body: JSON.stringify(s) });
    if (!p.ok) throw new Error(`Charge Amps ström ${p.status}`);
  }
}

export class MyUplink {
  static API = "https://api.myuplink.com";
  private token = "";
  constructor(private cid: string, private secret: string, private dev = "") {}
  private async auth() {
    if (!this.token) {
      const r = await fetch(`${MyUplink.API}/oauth/token`, { method: "POST", body: new URLSearchParams({
        grant_type: "client_credentials", client_id: this.cid, client_secret: this.secret, scope: "READSYSTEM WRITESYSTEM" }) });
      if (!r.ok) throw new Error(`myUplink inloggning ${r.status}`);
      this.token = (await r.json()).access_token;
    }
    return { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" };
  }
  async deviceId() {
    if (this.dev) return this.dev;
    const r = await fetch(`${MyUplink.API}/v2/systems/me`, { headers: await this.auth() });
    if (!r.ok) throw new Error(`myUplink ${r.status}`);
    this.dev = (await r.json()).systems[0].devices[0].id;
    return this.dev;
  }
  async points(): Promise<{ parameterId: string | number; parameterName?: string; value: number; writable?: boolean }[]> {
    const r = await fetch(`${MyUplink.API}/v2/devices/${await this.deviceId()}/points`, { headers: await this.auth() });
    if (!r.ok) throw new Error(`myUplink ${r.status}`);
    return await r.json();
  }
  async setPoint(param: string, value: number) {
    const r = await fetch(`${MyUplink.API}/v2/devices/${await this.deviceId()}/points`, {
      method: "PATCH", headers: await this.auth(), body: JSON.stringify({ [param]: value }) });
    if (r.status === 403) throw new Error("myUplink nekade skrivning. Kräver Premium/Manage.");
    if (!r.ok) throw new Error(`myUplink ${r.status}`);
  }
}
