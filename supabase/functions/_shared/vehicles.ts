// Elbilarnas batterinivå via Tibber Data API (officiellt, gratis). Bilarna kopplas först i Tibber-appen.
// Inloggning med OAuth2 (authorization code + PKCE). Refresh-token roterar och sparas i Vault.
import { parseVehicle, type Car } from "./logic.ts";

export const TIBBER_AUTH = "https://thewall.tibber.com/connect/authorize";
export const TIBBER_TOKEN = "https://thewall.tibber.com/connect/token";
export const TIBBER_DATA = "https://data-api.tibber.com/v1";
export const TIBBER_SCOPES = "openid profile email offline_access data-api-user-read data-api-homes-read data-api-vehicles-read";

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export function randomToken(bytes = 32): string { return b64url(crypto.getRandomValues(new Uint8Array(bytes))); }
export async function pkceChallenge(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

export async function authorizeUrl(clientId: string, redirect: string, state: string, verifier: string): Promise<string> {
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirect, scope: TIBBER_SCOPES,
    state, code_challenge: await pkceChallenge(verifier), code_challenge_method: "S256" });
  return `${TIBBER_AUTH}?${q}`;
}

export interface Tokens { access: string; refresh: string; exp: number }

async function tokenReq(body: Record<string, string>): Promise<Tokens> {
  const r = await fetch(TIBBER_TOKEN, { method: "POST", body: new URLSearchParams(body),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Tibber-inloggning ${r.status} ${j.error ?? ""}`.trim());
  return { access: j.access_token, refresh: j.refresh_token ?? body.refresh_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
}
export function exchangeCode(clientId: string, secret: string, code: string, redirect: string, verifier: string) {
  return tokenReq({ grant_type: "authorization_code", code, redirect_uri: redirect, client_id: clientId,
    client_secret: secret, code_verifier: verifier });
}
export function refreshTokens(clientId: string, secret: string, refresh: string) {
  return tokenReq({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId, client_secret: secret });
}

async function get(access: string, path: string) {
  const r = await fetch(`${TIBBER_DATA}${path}`, { headers: { Authorization: `Bearer ${access}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15000) });
  if (r.status === 401) throw new TokenExpired();
  if (!r.ok) throw new Error(`Tibber Data API ${r.status}`);
  return await r.json();
}
export class TokenExpired extends Error { constructor() { super("Tibber-token har gått ut"); } }

/** Alla bilar i kontot med senaste värden. */
export async function fetchCars(access: string, now = new Date()): Promise<Car[]> {
  const homes = (await get(access, "/homes")).homes ?? [];
  const cars: Car[] = [], seen = new Set<string>();
  for (const h of homes) {
    const devs = (await get(access, `/homes/${h.id}/devices`)).devices ?? [];
    for (const d of devs) {
      if (seen.has(d.id)) continue;
      seen.add(d.id);
      const det = await get(access, `/homes/${h.id}/devices/${d.id}`);
      // med bara bil-scopet (inga laddare/termostater) listar Tibber bara bilar
      cars.push(parseVehicle({ ...d, ...det }, now));
    }
  }
  return cars;
}
