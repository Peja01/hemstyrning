from datetime import datetime, time, timedelta
from zoneinfo import ZoneInfo

from hemstyrning import peakguard, planner
from hemstyrning.config import ChargerConfig, HeatPumpConfig, TariffConfig, load
from hemstyrning.sources import prices, smhi, tibber_pulse
from hemstyrning.tariff import PeakTracker, counts

TZ = ZoneInfo("Europe/Stockholm")


def day_prices(start: datetime, values: list[float], minutes: int = 60):
    return [
        prices.PriceSlot(start + timedelta(minutes=i * minutes), start + timedelta(minutes=(i + 1) * minutes), v)
        for i, v in enumerate(values)
    ]


# ---- källor ----------------------------------------------------------------
def test_parse_prices():
    s = prices.parse([{"SEK_per_kWh": 0.42, "EUR_per_kWh": 0.04, "EXR": 11,
                       "time_start": "2026-12-12T00:00:00+01:00", "time_end": "2026-12-12T00:15:00+01:00"}])
    assert s[0].sek_per_kwh == 0.42 and (s[0].end - s[0].start) == timedelta(minutes=15)


def test_parse_smhi_snow1g():
    w = smhi.parse({"timeSeries": [
        {"time": "2026-12-12T10:00:00Z", "data": {"air_temperature": -7.5, "wind_speed": 3.1}},
        {"time": "2026-12-12T11:00:00Z", "data": {"wind_speed": 3.0}},
    ]})
    assert len(w) == 1 and w[0].temp_c == -7.5


def test_parse_pulse():
    r = tibber_pulse.parse({"timestamp": "2026-12-12T10:00:02.000+01:00", "power": 4200,
                            "powerProduction": 0, "currentL1": 8.1, "currentL2": 5.0, "currentL3": None})
    assert r.power_w == 4200 and r.currents_a[0] == 8.1


def test_example_config_loads():
    cfg = load("config.example.yaml")
    assert cfg.area == "SE2" and len(cfg.chargers) == 2 and cfg.dry_run
    assert cfg.chargers[0].ready_by == time(7, 0)
    assert cfg.tariff.window_end == time(22, 0)


# ---- tariff ------------------------------------------------------------------
def test_counts_window_and_season():
    cfg = TariffConfig()
    assert counts(cfg, datetime(2026, 12, 14, 8, 0, tzinfo=TZ))
    assert not counts(cfg, datetime(2026, 12, 14, 23, 0, tzinfo=TZ))
    assert not counts(cfg, datetime(2026, 6, 14, 8, 0, tzinfo=TZ))


def test_tracker_hour_average_and_monthly_peaks():
    cfg = TariffConfig(peaks_per_month=2)
    tr = PeakTracker(cfg)
    base = datetime(2026, 12, 14, 8, 0, tzinfo=TZ)
    # 30 min på 8 kW + 30 min på 2 kW = 5 kW i snitt
    for s in range(0, 3600, 10):
        tr.add(base + timedelta(seconds=s), 8000 if s < 1800 else 2000)
    tr.add(base + timedelta(hours=1, seconds=5), 1000)
    assert abs(tr.daily_peaks["2026-12-14"] - 5.0) < 0.05
    # en annan dag med 7 kW
    d2 = base + timedelta(days=1)
    for s in range(0, 3601, 60):
        tr.add(d2 + timedelta(seconds=s), 7000)
    tr.add(d2 + timedelta(hours=1, seconds=60), 0)
    assert tr.month_peaks("2026-12") == [pytest_approx(7.0), pytest_approx(5.0)]
    # målet höjs till lägsta räknade topp när månaden redan har N toppar över målet
    assert tr.effective_target_kw(d2) == pytest_approx(6.0)


def pytest_approx(v):
    import pytest
    return pytest.approx(v, abs=0.1)


def test_night_hours_do_not_count():
    tr = PeakTracker(TariffConfig())
    base = datetime(2026, 12, 14, 2, 0, tzinfo=TZ)
    for s in range(0, 3700, 60):
        tr.add(base + timedelta(seconds=s), 11000)
    assert tr.daily_peaks == {}


# ---- effektvakt --------------------------------------------------------------
def test_budget_reduces_chargers_when_hour_is_heavy():
    # halva timmen gått, 4 kWh förbrukat, mål 6 kW -> 6*0.95-4 = 1.7 kWh kvar på 0.5 h = 3.4 kW
    b = peakguard.charger_budget_w(counts=True, target_kw=6, used_kwh=4, elapsed_h=0.5, remaining_h=0.5,
                                   house_w=9000, chargers_w=7000)
    assert abs(b - (3400 - 2000)) < 1


def test_no_budget_outside_window():
    assert peakguard.charger_budget_w(counts=False, target_kw=6, used_kwh=9, elapsed_h=.5, remaining_h=.5,
                                      house_w=1, chargers_w=0) is None


def test_allocate_priority_and_min_current():
    a = peakguard.ChargerState("Halo", 3, 6, 16, 1, True)
    z = peakguard.ChargerState("Zaptec", 3, 6, 16, 2, True)
    # 6 kW räcker till 8 A på Halo; resten (480 W) är under minsta ström för Zaptec
    out = peakguard.allocate([z, a], 6000, None)
    assert out == {"Halo": 8, "Zaptec": 0}
    # obegränsad budget men säkring ger 14 A totalt
    out = peakguard.allocate([a, z], None, 14)
    assert out == {"Halo": 14, "Zaptec": 0}
    assert peakguard.allocate([a, z], None, None) == {"Halo": 16, "Zaptec": 16}


def test_fuse_headroom():
    assert peakguard.fuse_headroom_a(20, (18.0, 10.0, None), 10) == 11.0
    # solel: alla faser matar ut, laddarna får nästan hela säkringen
    assert abs(peakguard.fuse_headroom_a(20, (14.0, 14.0, 14.0), 0, export_w=10080) - 17.32) < 0.01
    assert peakguard.fuse_headroom_a(20, (12.0, 2.0, 2.0), 0, export_w=2000) == 11.0


# ---- planerare ---------------------------------------------------------------
def test_charging_needs_two_hours_at_11kw():
    now = datetime(2026, 12, 14, 18, 0, tzinfo=TZ)
    p = day_prices(now, [2.0, 1.8, 1.5, 1.0, 0.8, 0.3, 0.2, 0.25, 0.4, 0.9, 1.2, 1.5, 2.5])
    c = ChargerConfig("Halo", "chargeamps", max_a=16, phases=3, energy_kwh=22, ready_by=time(7, 0))
    plan = planner.plan_charging(c, p, TariffConfig(), now)
    assert [s.hour for s in plan.slots] == [0, 1]
    assert plan.active(datetime(2026, 12, 15, 0, 30, tzinfo=TZ), 60)
    assert not plan.active(datetime(2026, 12, 15, 2, 30, tzinfo=TZ), 60)


def test_heat_plan_preheats_cheap_cold_and_lowers_expensive():
    now = datetime(2026, 12, 14, 0, 0, tzinfo=TZ)
    p = day_prices(now, [0.2, 0.2, 0.3, 0.5, 0.8, 1.0, 2.0, 2.5])
    wx = [smhi.WeatherPoint(now + timedelta(hours=i), -5.0) for i in range(8)]
    steps = planner.plan_heat(HeatPumpConfig(), p, wx, TariffConfig(), now)
    assert steps[0].offset == 2           # natt, billigt och kallt
    assert steps[-1].offset == -3         # dyrt
    wx = [smhi.WeatherPoint(now + timedelta(hours=i), -20.0) for i in range(8)]
    steps = planner.plan_heat(HeatPumpConfig(), p, wx, TariffConfig(), now)
    assert steps[-1].offset == -1         # sänk mindre när det är mycket kallt


def test_heat_plan_flat_prices_does_nothing():
    now = datetime(2026, 12, 14, 0, 0, tzinfo=TZ)
    p = day_prices(now, [0.5, 0.52, 0.51, 0.55])
    assert all(s.offset == 0 for s in planner.plan_heat(HeatPumpConfig(), p, [], TariffConfig(), now))


# ---- delad laddkapacitet och prioriterad bil ------------------------------------
def _two_chargers():
    return [ChargerConfig("Halo", "chargeamps", max_a=16, phases=3, energy_kwh=11, ready_by=time(7, 0), priority=1),
            ChargerConfig("Zaptec", "zaptec", max_a=16, phases=3, energy_kwh=11, ready_by=time(7, 0), priority=2)]


def test_shared_capacity_spreads_cars_over_cheapest_hours():
    now = datetime(2026, 12, 14, 18, 0, tzinfo=TZ)
    p = day_prices(now, [2.0, 1.8, 1.5, 1.0, 0.8, 0.3, 0.2, 0.25, 0.4, 0.9, 1.2, 1.5, 2.5])
    plans = planner.plan_charging_all(_two_chargers(), p, TariffConfig(), now, capacity_kw=11.04)
    halo = [s.hour for s in plans["Halo"].slots]
    zap = [s.hour for s in plans["Zaptec"].slots]
    assert halo == [0] and zap == [1]          # ingen period dubbelbokad
    assert plans["Halo"].energy_kwh >= 11 - 0.1


def test_priority_car_gets_cheapest_hour():
    now = datetime(2026, 12, 14, 18, 0, tzinfo=TZ)
    p = day_prices(now, [2.0, 1.8, 1.5, 1.0, 0.8, 0.3, 0.2, 0.25, 0.4, 0.9, 1.2, 1.5, 2.5])
    plans = planner.plan_charging_all(_two_chargers(), p, TariffConfig(), now, capacity_kw=11.04, priority="Zaptec")
    assert [s.hour for s in plans["Zaptec"].slots] == [0]
    assert [s.hour for s in plans["Halo"].slots] == [1]


def test_priority_car_is_allocated_first():
    a = peakguard.ChargerState("Halo", 3, 6, 16, 1, True)
    z = peakguard.ChargerState("Zaptec", 3, 6, 16, 0, True)   # prioriterad
    assert peakguard.allocate([a, z], 6000, None) == {"Halo": 0, "Zaptec": 8}


# ---- innetemperatur och elpatron -------------------------------------------------
def _step(off):
    return planner.HeatStep(datetime(2026, 12, 14, 18, 0, tzinfo=TZ), off, "dyrt" if off < 0 else "billigt")


def test_below_min_indoor_forces_heat_and_addition():
    d = planner.heat_decision(HeatPumpConfig(min_indoor_c=20), _step(-3), 19.6, addition_mode="off")
    assert d.offset == 2 and d.addition_on and d.safety


def test_near_min_indoor_does_not_lower():
    d = planner.heat_decision(HeatPumpConfig(min_indoor_c=20), _step(-3), 20.3)
    assert d.offset == 0


def test_expensive_blocks_addition_in_auto():
    d = planner.heat_decision(HeatPumpConfig(min_indoor_c=20), _step(-3), 21.5)
    assert d.offset == -3 and not d.addition_on


def test_peak_tight_blocks_addition_and_manual_override():
    assert not planner.heat_decision(HeatPumpConfig(), _step(1), 21.5, peak_tight=True).addition_on
    assert planner.heat_decision(HeatPumpConfig(), _step(-3), 21.5, addition_mode="on").addition_on


def test_comfort_mode_never_lowers_and_warm_house_skips_preheat():
    assert planner.heat_decision(HeatPumpConfig(), _step(-3), 21.5, mode="komfort").offset == 0
    assert planner.heat_decision(HeatPumpConfig(max_indoor_c=23), _step(2), 23.4).offset == 0


# ---- riktigt svar från elprisetjustnu.se (SE2, 2026-12-12) -------------------------
REAL_SE2 = [
    {"SEK_per_kWh": 0.96513, "EUR_per_kWh": 0.08566, "EXR": 11.266991,
     "time_start": "2026-12-12T00:00:00+01:00", "time_end": "2026-12-12T00:15:00+01:00"},
    {"SEK_per_kWh": 0.84412, "EUR_per_kWh": 0.07492, "EXR": 11.266991,
     "time_start": "2026-12-12T00:15:00+01:00", "time_end": "2026-12-12T00:30:00+01:00"},
]


def test_parse_real_elprisetjustnu_response():
    s = prices.parse(REAL_SE2)
    assert s[0].sek_per_kwh == 0.96513 and s[1].start.minute == 15
    assert s[0].start.utcoffset() == timedelta(hours=1)


# ---- loggning ---------------------------------------------------------------------
def test_history_logs_prices_power_and_quarter_cost(tmp_path):
    from hemstyrning.history import History
    h = History(tmp_path / "h.db")
    h.log_prices("SE2", prices.parse(REAL_SE2))
    base = datetime(2026, 12, 12, 0, 0, tzinfo=TZ)
    for s in range(0, 15 * 60 + 1, 10):            # 4 kW i 15 minuter = 1 kWh
        h.add_reading(base + timedelta(seconds=s), 4000, (6.0, 5.0, 6.5))
    h.add_reading(base + timedelta(minutes=15, seconds=10), 0)
    q = h.quarters(base)
    assert abs(q[0]["kwh"] - 1.0) < 0.01 and abs(q[0]["cost_sek"] - 0.965) < 0.01
    d = h.daily(base)
    assert d[0]["day"] == "2026-12-12" and abs(d[0]["max_kw"] - 4.0) < 0.05
    minutes = h.db.execute("SELECT COUNT(*), AVG(avg_w), AVG(l1_a) FROM power").fetchone()
    assert minutes[0] >= 15 and abs(minutes[1] - 4000) < 1 and abs(minutes[2] - 6.0) < 0.01
    h.log_event(base, "Halo", "laddström A", 10, "plan")
    assert h.events()[0]["device"] == "Halo"
    csv_text = h.export_csv("energy", "2026-12-12", "2026-12-13")
    assert csv_text.splitlines()[0] == "start;kwh;avg_kw;sek_per_kwh;cost_sek" and "0,96513" in csv_text
    assert "SE2" in h.export_csv("prices", "2026", "2027")
