-- Hemstyrning: allt ligger i schemat "hem" så att det kan flyttas till ett eget projekt senare.
-- Ingen tabell utanför "hem" skapas eller ändras, förutom cron-jobb som heter "hem-...".

create schema if not exists hem;
revoke all on schema hem from public, anon, authenticated;

-- Konfiguration (motsvarar config.yaml) och inställningar från appen
create table if not exists hem.config (
  id int primary key default 1 check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create table if not exists hem.settings (
  id int primary key default 1 check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
-- Körtillstånd: planer, senaste mätvärden, skickade värden, fel
create table if not exists hem.state (
  id int primary key default 1 check (id = 1),
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Loggning
create table if not exists hem.prices (
  area text not null,
  start timestamptz not null,
  "end" timestamptz not null,
  sek_per_kwh double precision not null,
  primary key (area, start)
);
create table if not exists hem.power (
  minute timestamptz primary key,
  power_w double precision,
  l1_a double precision, l2_a double precision, l3_a double precision,
  acc_day_kwh double precision,
  acc_hour_kwh double precision
);
create table if not exists hem.energy (
  start timestamptz primary key,          -- kvartens start
  kwh double precision not null default 0,
  sek_per_kwh double precision,
  cost_sek double precision
);
create table if not exists hem.events (
  id bigserial primary key,
  ts timestamptz not null default now(),
  device text not null,
  action text not null,
  value text,
  reason text
);
create index if not exists events_ts on hem.events (ts desc);

-- Vem får använda appen (Supabase Auth-användare)
create table if not exists hem.members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  added_at timestamptz not null default now()
);

-- Ingen åtkomst via det publika API:t. Edge Functions använder databasanslutningen direkt.
do $$
declare t text;
begin
  foreach t in array array['config','settings','state','prices','power','energy','events','members'] loop
    execute format('alter table hem.%I enable row level security', t);
    execute format('revoke all on hem.%I from public, anon, authenticated', t);
  end loop;
end $$;

insert into hem.config (id, data) values (1, '{
  "area": "SE2", "lat": 63.18, "lon": 14.64, "dry_run": true, "charging_capacity_kw": 11,
  "tariff": {"measure_minutes": 60, "window_start": "06:00", "window_end": "22:00", "weekdays_only": false,
             "months": [11,12,1,2,3], "peaks_per_month": 3, "one_peak_per_day": true,
             "price_per_kw": 60, "target_kw": 6.0, "main_fuse_a": 20},
  "chargers": [
    {"name": "Halo", "type": "chargeamps", "car": "Kia EV6", "id": "", "connector": 1, "phases": 3,
     "min_a": 6, "max_a": 16, "priority": 1, "energy_kwh": 20, "ready_by": "07:00"},
    {"name": "Zaptec", "type": "zaptec", "car": "Citroën ë-C4", "id": "", "phases": 3,
     "min_a": 6, "max_a": 16, "priority": 2, "energy_kwh": 20, "ready_by": "07:00"}
  ],
  "heatpump": {"device_id": "", "offset_param": "47011", "min_offset": -3, "max_offset": 2,
               "preheat_below_c": 5, "indoor_temp_param": "40033", "min_indoor_c": 20, "max_indoor_c": 23,
               "addition_param": "", "addition_on_value": 9, "addition_off_value": 0}
}'::jsonb) on conflict (id) do nothing;
insert into hem.settings (id) values (1) on conflict (id) do nothing;
insert into hem.state (id) values (1) on conflict (id) do nothing;

-- Nyckel som cron-jobbet skickar till hem-tick
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'hem_cron_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(24), 'hex'), 'hem_cron_key', 'Hemstyrning: nyckel för cron till hem-tick');
  end if;
end $$;

-- Gallring: effekt per minut sparas i 400 dagar
create or replace function hem.prune() returns void language sql security definer set search_path = '' as $$
  delete from hem.power where minute < now() - interval '400 days';
$$;
revoke all on function hem.prune() from public, anon, authenticated;
