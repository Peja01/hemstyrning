// SAJ Elekeeper (eop.saj-electric.com): samma inloggning som i Elekeeper-appen.
// SAJ har inget öppet API för privatpersoner, så anropen signeras som Elekeepers webbsida gör
// (samma metod som pysaj-elekeeper och Home Assistant-integrationerna).
import { createCipheriv, createHash } from "node:crypto";

const BASE = "https://eop.saj-electric.com/dev-api";
const CLIENT_ID = "esolar-monitor-admin";
const SIGN_KEY = "ktoKRLgQPjvNyUZO8lVc9kU1Bsip6XIe";
const PW_KEY = "ec1840a7c53cf0709eb784be480379b6";
const ALPHA = "ABCDEFGHJKMNPQRSTWXYZabcdefhijkmnprstwxyz2345678";

type Params = Record<string, string | number | boolean | null | undefined>;

export function encryptPassword(pw: string): string {
  const c = createCipheriv("aes-128-ecb", Buffer.from(PW_KEY, "hex"), null);
  return Buffer.concat([c.update(pw, "utf8"), c.final()]).toString("hex");
}

/** Lägger till gemensamma fält och signatur. Inloggningen signerar bara de gemensamma fälten. */
export function signParams(params: Params, onlyCommon = false, now = new Date(), rnd?: string): Record<string, string> {
  const random = rnd ?? Array.from({ length: 32 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join("");
  const common: Record<string, string> = {
    appProjectName: "elekeeper", clientDate: now.toISOString().slice(0, 10), lang: "en",
    timeStamp: String(now.getTime()), random,
  };
  const req: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...params, ...common })) if (v != null && v !== "") req[k] = String(v);
  const src: Record<string, string> = { ...(onlyCommon ? common : req) };
  for (const k of ["confirmPassword", "rememberMe", "uuid"]) delete src[k];
  src.clientId = CLIENT_ID;
  const keys = Object.keys(src);
  const canon = keys.map((k) => `${k}=${src[k]}`).sort().join("&");
  const md5 = createHash("md5").update(`${canon}&key=${SIGN_KEY}`).digest("hex");
  const signature = createHash("sha1").update(md5).digest("hex").toUpperCase();
  return { ...req, appProjectName: "elekeeper", clientId: CLIENT_ID, signParams: keys.join(","), signature };
}

export interface SajSession { token: string; at: string; plant?: string; sn?: string }
export interface SolarNow { ts: Date; pv_w: number | null; today_kwh: number | null; today_export_kwh: number | null }

const num = (v: unknown) => (v == null || v === "" || isNaN(Number(v)) ? null : Number(v));

export class Saj {
  constructor(private user: string, private pw: string, public s: SajSession | null) {}

  private async req(method: "GET" | "POST", path: string, params: Params, auth = true, onlyCommon = false) {
    const p = signParams(params, onlyCommon);
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "Content-Language": "zh_CN", enableSign: "false", lang: "en",
    };
    if (auth) headers.Authorization = `Bearer ${this.s?.token}`;
    const qs = new URLSearchParams(p).toString();
    const r = method === "GET"
      ? await fetch(`${BASE}${path}?${qs}`, { headers })
      : await fetch(`${BASE}${path}`, { method, headers, body: qs });
    if (!r.ok) throw new Error(`SAJ ${r.status}`);
    const j = await r.json();
    if (j.errCode && j.errCode !== 0) throw new Error(`SAJ: ${j.errMsg ?? j.errCode}`);
    return j.data ?? {};
  }

  async login() {
    const d = await this.req("POST", "/api/v1/sys/login",
      { username: this.user, password: encryptPassword(this.pw), rememberMe: false, loginType: 1 }, false, true);
    if (!d.token) throw new Error("SAJ: inloggningen gav ingen nyckel");
    this.s = { token: d.token, at: new Date().toISOString() };
  }

  /** Anrop med ny inloggning om nyckeln är gammal eller nekas. */
  private async get(path: string, params: Params) {
    if (!this.s?.token || Date.now() - Date.parse(this.s.at) > 6 * 3600e3) await this.login();
    try { return await this.req("GET", path, params); }
    catch { const keep = this.s; await this.login(); this.s = { ...this.s!, plant: keep?.plant, sn: keep?.sn }; return await this.req("GET", path, params); }
  }

  async solarNow(): Promise<SolarNow> {
    if (!this.s?.token) await this.login();
    if (!this.s!.plant) {
      const list = await this.get("/api/v1/monitor/plant/getEndUserPlantList", { pageNo: 1, pageSize: 10 });
      const p = (list.list ?? [])[0];
      if (!p) throw new Error("SAJ: hittade ingen anläggning på kontot");
      this.s!.plant = String(p.plantUid);
      const info = await this.get("/api/v1/monitor/plant/getOnePlantInfo", { plantUid: this.s!.plant });
      this.s!.sn = String((info.deviceSnList ?? [])[0] ?? (info.devices ?? []).find((d: any) => d?.deviceSn)?.deviceSn ?? "") || undefined;
    }
    const d = await this.get("/api/v1/monitor/home/getPlantStatisticsData", { plantUid: this.s!.plant, deviceSn: this.s!.sn });
    return parseSajStats(d);
  }
}

export function parseSajStats(d: Record<string, unknown>, now = new Date()): SolarNow {
  return {
    ts: now,
    pv_w: num(d.powerNow),
    today_kwh: num(d.todayPvEnergy),
    today_export_kwh: num(d.todaySellEnergy),
  };
}
