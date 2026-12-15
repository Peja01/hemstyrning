-- Långtidshistorik: en rad per timme som sparas för alltid (cirka 1 MB per år).
-- Detaljdata (minut, kvart, solavläsningar) gallras efter en tid, se hem.prune().

create table if not exists hem.hourly (
  hour timestamptz primary key,
  kwh double precision,               -- köpt el
  cost_sek double precision,          -- spotkostnad (kWh × spotpris)
  tibber_cost_sek double precision,   -- kostnad enligt Tibber (med påslag och moms), om den finns
  spot_sek_per_kwh double precision,  -- snitt av spotpriset under timmen
  max_w double precision,             -- högsta minuteffekt
  avg_w double precision,
  solar_kwh double precision,         -- solproduktion (växelriktaren)
  export_kwh double precision,        -- såld el
  src text                            -- 'pulse' (egna mätningar) eller 'tibber' (mätardata från Tibber)
);

-- Avläsningar från växelriktaren var 5:e minut (dygnets ackumulerade värden).
create table if not exists hem.solar (
  ts timestamptz primary key,
  pv_w double precision,
  today_kwh double precision,
  today_export_kwh double precision
);

alter table hem.hourly enable row level security;
alter table hem.solar enable row level security;
revoke all on hem.hourly, hem.solar from public, anon, authenticated;

-- Räknar om timraderna från detaljdata från och med "since".
create or replace function hem.rollup(since timestamptz, until timestamptz default 'infinity') returns void
language plpgsql security definer set search_path = '' as $$
declare
  s timestamptz := date_trunc('hour', since);
  a text := coalesce((select data->>'area' from hem.config where id = 1), 'SE2');
begin
  insert into hem.hourly (hour, spot_sek_per_kwh)
  select date_trunc('hour', start), avg(sek_per_kwh) from hem.prices where area = a and start >= s and start < until group by 1
  on conflict (hour) do update set spot_sek_per_kwh = excluded.spot_sek_per_kwh;

  insert into hem.hourly (hour, kwh, cost_sek, src)
  select date_trunc('hour', start), sum(kwh), sum(cost_sek), 'pulse' from hem.energy where start >= s and start < until group by 1
  on conflict (hour) do update set kwh = excluded.kwh, cost_sek = excluded.cost_sek, src = 'pulse'
    where hem.hourly.src is distinct from 'tibber';

  insert into hem.hourly (hour, max_w, avg_w)
  select date_trunc('hour', minute), max(power_w), avg(power_w) from hem.power where minute >= s and minute < until group by 1
  on conflict (hour) do update set max_w = excluded.max_w, avg_w = excluded.avg_w;

  -- Sol: skillnad mellan dygnsräknarna, per timme
  insert into hem.hourly (hour, solar_kwh, export_kwh)
  select date_trunc('hour', ts), sum(greatest(coalesce(today_kwh - pk, 0), 0)),
         sum(greatest(today_export_kwh - pe, 0))
  from (
    select ts, today_kwh, today_export_kwh,
      lag(today_kwh) over w as pk, lag(today_export_kwh) over w as pe
    from hem.solar where ts >= s - interval '1 day' and ts < until
    window w as (partition by (ts at time zone 'Europe/Stockholm')::date order by ts)
  ) r where ts >= s group by 1
  on conflict (hour) do update set solar_kwh = excluded.solar_kwh,
    export_kwh = coalesce(hem.hourly.export_kwh, excluded.export_kwh);

  update hem.hourly set cost_sek = kwh * spot_sek_per_kwh
  where hour >= s and hour < until and src = 'tibber' and kwh is not null and spot_sek_per_kwh is not null;
end $$;
revoke all on function hem.rollup(timestamptz, timestamptz) from public, anon, authenticated;

-- Gallring. Timraderna i hem.hourly sparas för alltid.
create or replace function hem.prune() returns void language sql security definer set search_path = '' as $$
  delete from hem.power where minute < now() - interval '90 days';
  delete from hem.solar where ts < now() - interval '90 days';
  delete from hem.energy where start < now() - interval '2 years';
  delete from hem.prices where start < now() - interval '2 years';
  delete from hem.events where ts < now() - interval '2 years';
$$;
revoke all on function hem.prune() from public, anon, authenticated;

select hem.rollup('-infinity');

select cron.schedule('hem-rollup', '*/5 * * * *', $$ select hem.rollup(now() - interval '2 hours'); $$);
