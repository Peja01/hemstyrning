// Databasåtkomst till schemat "hem" via projektets direkta Postgres-anslutning.
import postgres from "npm:postgres@3.4.5";
import type { Config, Settings } from "./logic.ts";

export const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 5 });

export const SECRET_NAMES = [
  "tibber_token", "tibber_home_id", "zaptec_user", "zaptec_password",
  "chargeamps_user", "chargeamps_password", "chargeamps_api_key",
  "myuplink_client_id", "myuplink_client_secret", "saj_user", "saj_password",
  "tibber_client_id", "tibber_client_secret",
] as const;
export type SecretName = typeof SECRET_NAMES[number];
/** Hemligheter som bara servern skriver (aldrig via appen). */
export const INTERNAL_SECRETS = ["tibber_tokens", "tibber_oauth"] as const;
export type InternalSecret = typeof INTERNAL_SECRETS[number];

/** Hemligheter: först Edge Function-secrets (VERSALER), annars Vault ("hem_" + namn). */
export async function loadSecrets(): Promise<Record<SecretName, string | undefined>> {
  const rows = await sql`select name, decrypted_secret from vault.decrypted_secrets where name like 'hem\\_%' escape '\\'`;
  const vault = new Map(rows.map((r) => [String(r.name).slice(4), String(r.decrypted_secret)]));
  const out = {} as Record<SecretName, string | undefined>;
  for (const n of SECRET_NAMES) out[n] = Deno.env.get(n.toUpperCase()) || vault.get(n) || undefined;
  return out;
}
export async function getSecret(name: SecretName | InternalSecret): Promise<string | undefined> {
  const [r] = await sql`select decrypted_secret from vault.decrypted_secrets where name = ${"hem_" + name}`;
  return r?.decrypted_secret ?? undefined;
}
export async function setSecret(name: SecretName | InternalSecret, value: string) {
  const full = "hem_" + name;
  const [row] = await sql`select id from vault.secrets where name = ${full}`;
  if (row) await sql`select vault.update_secret(${row.id}, ${value})`;
  else await sql`select vault.create_secret(${value}, ${full}, 'Hemstyrning')`;
}
export async function cronKey(): Promise<string> {
  const [r] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'hem_cron_key'`;
  return r?.decrypted_secret ?? "";
}

export async function loadAll(): Promise<{ cfg: Config; settings: Settings; state: Record<string, any> }> {
  const [c] = await sql`select data from hem.config where id = 1`;
  const [s] = await sql`select data from hem.settings where id = 1`;
  const [st] = await sql`select data from hem.state where id = 1`;
  return { cfg: c.data, settings: s.data ?? {}, state: st.data ?? {} };
}
export async function saveState(state: Record<string, unknown>) {
  await sql`update hem.state set data = ${sql.json(state as any)}, updated_at = now() where id = 1`;
}
export async function saveSettings(settings: Settings) {
  await sql`update hem.settings set data = ${sql.json(settings as any)}, updated_at = now() where id = 1`;
}
export async function logEvent(device: string, action: string, value: unknown, reason: string) {
  await sql`insert into hem.events (device, action, value, reason) values (${device}, ${action}, ${String(value)}, ${reason})`;
}

/** Konfiguration med inställningar från appen inlagda. */
export function effectiveConfig(cfg: Config, s: Settings): Config {
  const c: Config = structuredClone(cfg);
  if (s.min_indoor_c != null) c.heatpump.min_indoor_c = s.min_indoor_c;
  for (const ch of c.chargers) if (s.ready_by?.[ch.name]) ch.ready_by = s.ready_by[ch.name];
  return c;
}
