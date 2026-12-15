"""Huvudloop: hämtar data, planerar och styr enheterna."""
from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

from . import peakguard, planner
from .config import Config, _t
from .devices.chargers import ChargeAmps, Charger, DryRunCharger, Zaptec
from .devices.heatpump import MyUplink
from .history import History
from .sources import prices as price_src
from .sources import smhi, tibber_pulse
from .tariff import PeakTracker, counts

log = logging.getLogger(__name__)
TZ = ZoneInfo("Europe/Stockholm")
STATE_DIR = Path("data")

WRITE_INTERVAL_S = 60     # skicka inte ny ström oftare än så (sänkningar går alltid igenom)
CONTROL_INTERVAL_S = 15
REPLAN_INTERVAL_S = 15 * 60
HEAT_INTERVAL_S = 5 * 60


def now() -> datetime:
    return datetime.now(TZ)


@dataclass
class Settings:
    """Det som går att ändra i gränssnittet. Sparas i data/settings.json."""
    charger_mode: dict = field(default_factory=dict)   # namn -> "auto" | "on" | "off"
    priority: str | None = None                        # prioriterad bil (laddare)
    energy_kwh: dict = field(default_factory=dict)     # namn -> kWh att ladda
    ready_by: dict = field(default_factory=dict)       # namn -> "HH:MM"
    heat_mode: str = "auto"                            # "auto" | "komfort"
    addition_mode: str = "auto"                        # "auto" | "on" | "off"
    min_indoor_c: float | None = None


@dataclass
class State:
    prices: list = field(default_factory=list)
    forecast: list = field(default_factory=list)
    charge_plans: dict = field(default_factory=dict)
    heat_plan: list = field(default_factory=list)
    live: tibber_pulse.LiveReading | None = None
    allocation: dict = field(default_factory=dict)
    sent: dict = field(default_factory=dict)          # namn -> (ampere, tid)
    heat_offset: int | None = None
    heat_reason: str = ""
    heat_safety: bool = False
    addition_on: bool | None = None
    indoor_c: float | None = None
    peak_tight: bool = False
    errors: dict = field(default_factory=dict)


class Controller:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.state = State()
        self.settings = Settings()
        self.tracker = PeakTracker(cfg.tariff)
        STATE_DIR.mkdir(exist_ok=True)
        self.tracker.load(STATE_DIR / "peaks.json")
        self.history = History(STATE_DIR / "historik.db")
        self._load_settings()
        self.chargers: dict[str, Charger] = {}
        for c in cfg.chargers:
            dev: Charger
            if c.type == "zaptec":
                dev = Zaptec(c.name, cfg.zaptec_user, cfg.zaptec_password, c.id)
            elif c.type == "chargeamps":
                dev = ChargeAmps(c.name, cfg.chargeamps_user, cfg.chargeamps_password,
                                 cfg.chargeamps_api_key, c.id, c.connector)
            else:
                raise ValueError(f"Okänd laddartyp: {c.type}")
            self.chargers[c.name] = DryRunCharger(dev) if cfg.dry_run else dev
            self.settings.charger_mode.setdefault(c.name, "auto")
        self.heatpump = (
            MyUplink(cfg.myuplink_client_id, cfg.myuplink_client_secret, cfg.heatpump.device_id, cfg.dry_run)
            if cfg.myuplink_client_id else None
        )

    # ---- inställningar ------------------------------------------------------
    def _load_settings(self) -> None:
        p = STATE_DIR / "settings.json"
        if p.exists():
            try:
                self.settings = Settings(**json.loads(p.read_text()))
            except Exception:  # noqa: BLE001
                log.warning("Kunde inte läsa settings.json, använder standard")
        if self.settings.min_indoor_c is not None:
            self.cfg.heatpump.min_indoor_c = self.settings.min_indoor_c

    def save_settings(self) -> None:
        (STATE_DIR / "settings.json").write_text(json.dumps(self.settings.__dict__, ensure_ascii=False))

    def update_settings(self, data: dict) -> None:
        s = self.settings
        names = {c.name for c in self.cfg.chargers}
        if "priority" in data:
            s.priority = data["priority"] if data["priority"] in names else None
        for n, m in (data.get("charger_mode") or {}).items():
            if n in names and m in ("auto", "on", "off"):
                s.charger_mode[n] = m
        for n, v in (data.get("energy_kwh") or {}).items():
            if n in names:
                s.energy_kwh[n] = max(0.0, min(100.0, float(v)))
        for n, v in (data.get("ready_by") or {}).items():
            if n in names:
                _t(v)  # validera
                s.ready_by[n] = v
        if data.get("heat_mode") in ("auto", "komfort"):
            s.heat_mode = data["heat_mode"]
        if data.get("addition_mode") in ("auto", "on", "off"):
            s.addition_mode = data["addition_mode"]
        if "min_indoor_c" in data:
            s.min_indoor_c = max(15.0, min(25.0, float(data["min_indoor_c"])))
            self.cfg.heatpump.min_indoor_c = s.min_indoor_c
        self.save_settings()
        self.compute_plans(now())

    def _charger_cfgs(self):
        for c in self.cfg.chargers:
            if c.name in self.settings.ready_by:
                c.ready_by = _t(self.settings.ready_by[c.name])
        return self.cfg.chargers

    # ---- planering ---------------------------------------------------------
    async def replan(self) -> None:
        async with httpx.AsyncClient() as client:
            try:
                self.state.prices = await price_src.fetch_upcoming(client, self.cfg.area, now().date())
                self.history.log_prices(self.cfg.area, self.state.prices)
                self.state.errors.pop("prices", None)
            except Exception as e:  # noqa: BLE001
                self.state.errors["prices"] = str(e)
            try:
                self.state.forecast = await smhi.fetch(client, self.cfg.lat, self.cfg.lon)
                self.state.errors.pop("smhi", None)
            except Exception as e:  # noqa: BLE001
                self.state.errors["smhi"] = str(e)
        self.compute_plans(now())

    def compute_plans(self, t: datetime) -> None:
        self.state.charge_plans = planner.plan_charging_all(
            self._charger_cfgs(), self.state.prices, self.cfg.tariff, t,
            self.cfg.charging_capacity_kw, self.settings.priority, self.settings.energy_kwh)
        self.state.heat_plan = planner.plan_heat(
            self.cfg.heatpump, self.state.prices, self.state.forecast, self.cfg.tariff, t)

    # ---- effektvakt och laddning --------------------------------------------
    def wants_charge(self, name: str, t: datetime) -> bool:
        mode = self.settings.charger_mode.get(name, "auto")
        if mode != "auto":
            return mode == "on"
        plan = self.state.charge_plans.get(name)
        return bool(plan and plan.active(t, self._slot_minutes()))

    def _slot_minutes(self) -> int:
        p = self.state.prices
        return int((p[0].end - p[0].start).total_seconds() // 60) if p else 60

    def compute_allocation(self, t: datetime) -> dict[str, int]:
        live = self.state.live
        chargers_a = {n: (self.state.sent.get(n, (0, None))[0]) for n in self.chargers}
        states = [
            peakguard.ChargerState(c.name, c.phases, c.min_a, c.max_a,
                                   0 if c.name == self.settings.priority else c.priority,
                                   self.wants_charge(c.name, t), chargers_a[c.name])
            for c in self.cfg.chargers
        ]
        if live is None:
            self.state.peak_tight = False
            return {s.name: (s.min_a if s.wants_charge else 0) for s in states}
        used, elapsed, remaining = self.tracker.period_status(t)
        chargers_w = sum(s.current_a * 230 * s.phases for s in states)
        budget = peakguard.charger_budget_w(
            counts=counts(self.cfg.tariff, self.tracker.period or t),
            target_kw=self.tracker.effective_target_kw(t),
            used_kwh=used, elapsed_h=elapsed, remaining_h=remaining,
            house_w=live.power_w, chargers_w=chargers_w,
        )
        min_w = min((c.min_a * 230 * c.phases for c in self.cfg.chargers), default=4140)
        self.state.peak_tight = budget is not None and budget < min_w
        fuse = peakguard.fuse_headroom_a(self.cfg.tariff.main_fuse_a, live.currents_a, sum(chargers_a.values()),
                                         export_w=live.production_w)
        return peakguard.allocate(states, budget, fuse)

    async def control_once(self) -> None:
        t = now()
        alloc = self.compute_allocation(t)
        self.state.allocation = alloc
        for name, amps in alloc.items():
            prev, when = self.state.sent.get(name, (None, None))
            if prev == amps:
                continue
            lowering = prev is not None and amps < prev
            if not lowering and when and (t - when).total_seconds() < WRITE_INTERVAL_S:
                continue
            try:
                await self.chargers[name].set_current(amps)
                self.state.sent[name] = (amps, t)
                mode = self.settings.charger_mode.get(name, "auto")
                why = ("Effektvakten sänkte för att hålla effekttaket" if amps < (prev or 0) and self.wants_charge(name, t)
                       else {"on": "Du valde Ladda nu", "off": "Du valde Stoppa"}.get(mode, "Enligt planen (billig el)" if amps else "Planen är klar eller dyr period"))
                self.history.log_event(t, name, "laddström A", amps, why)
                self.state.errors.pop(name, None)
            except Exception as e:  # noqa: BLE001
                self.state.errors[name] = str(e)
                log.exception("Kunde inte styra %s", name)

    # ---- värmepump och elpatron ----------------------------------------------
    async def read_indoor(self) -> None:
        hp = self.cfg.heatpump
        if not self.heatpump or not hp.indoor_temp_param:
            return
        try:
            for p in await self.heatpump.points():
                if str(p.get("parameterId")) == hp.indoor_temp_param:
                    self.state.indoor_c = float(p["value"])
            self.state.errors.pop("innetemp", None)
        except Exception as e:  # noqa: BLE001
            self.state.errors["innetemp"] = str(e)

    async def heat_once(self) -> None:
        await self.read_indoor()
        self.apply_heat_decision(now())
        if not self.heatpump:
            return
        hp = self.cfg.heatpump
        try:
            if self.state.heat_offset != self._sent_offset:
                await self.heatpump.set_point(hp.offset_param, self.state.heat_offset)
                self._sent_offset = self.state.heat_offset
                self.history.log_event(now(), "värmepump", "förskjutning", self.state.heat_offset, self.state.heat_reason)
            if hp.addition_param and self.state.addition_on != self._sent_addition:
                value = hp.addition_on_value if self.state.addition_on else hp.addition_off_value
                await self.heatpump.set_point(hp.addition_param, value)
                self._sent_addition = self.state.addition_on
                self.history.log_event(now(), "elpatron", "tillåten" if self.state.addition_on else "blockerad", value, self.state.heat_reason)
            self.state.errors.pop("nibe", None)
        except Exception as e:  # noqa: BLE001
            self.state.errors["nibe"] = str(e)

    _sent_offset: int | None = None
    _sent_addition: bool | None = None

    def apply_heat_decision(self, t: datetime) -> None:
        step = planner.heat_offset_now(self.state.heat_plan, t)
        d = planner.heat_decision(self.cfg.heatpump, step, self.state.indoor_c,
                                  self.settings.heat_mode, self.settings.addition_mode, self.state.peak_tight)
        self.state.heat_offset, self.state.heat_reason = d.offset, d.reason
        self.state.addition_on, self.state.heat_safety = d.addition_on, d.safety

    # ---- loopar -----------------------------------------------------------
    async def _every(self, seconds: int, fn) -> None:
        while True:
            try:
                await fn()
            except Exception:  # noqa: BLE001
                log.exception("Fel i %s", fn.__name__)
            await asyncio.sleep(seconds)

    async def _pulse(self) -> None:
        if not self.cfg.tibber_token:
            log.warning("Ingen Tibber-token: effektvakten är avstängd")
            return
        async for r in tibber_pulse.stream(self.cfg.tibber_token, self.cfg.tibber_home_id):
            r.timestamp = r.timestamp.astimezone(TZ)
            self.state.live = r
            self.tracker.add(r.timestamp, r.power_w)
            self.history.add_reading(r.timestamp, r.power_w, r.currents_a)

    async def _save(self) -> None:
        self.tracker.save(STATE_DIR / "peaks.json")

    async def run(self) -> None:
        await asyncio.gather(
            self._every(REPLAN_INTERVAL_S, self.replan),
            self._every(CONTROL_INTERVAL_S, self.control_once),
            self._every(HEAT_INTERVAL_S, self.heat_once),
            self._every(300, self._save),
            self._pulse(),
        )

    # ---- för webbgränssnittet ----------------------------------------------
    def snapshot(self) -> dict:
        t = now()
        s, st = self.state, self.settings
        used, elapsed, remaining = self.tracker.period_status(t)
        month = t.strftime("%Y-%m")
        current_price = next((p.sek_per_kwh for p in s.prices if p.start <= t < p.end), None)
        hp = self.cfg.heatpump
        return {
            "time": t.isoformat(),
            "dry_run": self.cfg.dry_run,
            "area": self.cfg.area,
            "power_w": s.live.power_w if s.live else None,
            "phase_currents": s.live.currents_a if s.live else None,
            "price_now": current_price,
            "period": {
                "counts": counts(self.cfg.tariff, self.tracker.period or t),
                "used_kwh": round(used, 3),
                "projected_kw": round(used / elapsed, 2) if elapsed > 0.01 else None,
                "remaining_min": round(remaining * 60),
            },
            "peak_tight": s.peak_tight,
            "target_kw": self.tracker.effective_target_kw(t),
            "month_peaks_kw": [round(p, 2) for p in self.tracker.month_peaks(month)],
            "month_peak_avg_kw": round(self.tracker.month_peak_kw(month), 2),
            "est_power_fee_sek": round(self.tracker.month_peak_kw(month) * self.cfg.tariff.price_per_kw),
            "prices": [{"start": p.start.isoformat(), "sek": p.sek_per_kwh} for p in s.prices if p.end > t],
            "temps": [{"time": w.time.astimezone(TZ).isoformat(), "c": w.temp_c} for w in s.forecast[:48]],
            "outdoor_c": smhi.temp_at(s.forecast, t),
            "priority": st.priority,
            "chargers": {
                c.name: {
                    "car": c.car or c.name,
                    "mode": st.charger_mode.get(c.name, "auto"),
                    "allocated_a": s.allocation.get(c.name),
                    "phases": c.phases,
                    "energy_kwh": st.energy_kwh.get(c.name, c.energy_kwh),
                    "ready_by": c.ready_by.strftime("%H:%M"),
                    "planned_kw": {k.isoformat(): v for k, v in (s.charge_plans[c.name].kw or {}).items()}
                    if c.name in s.charge_plans else {},
                    "planned_kwh": s.charge_plans[c.name].energy_kwh if c.name in s.charge_plans else 0,
                    "deadline": s.charge_plans[c.name].deadline.isoformat() if c.name in s.charge_plans else None,
                }
                for c in self.cfg.chargers
            },
            "heat": {
                "mode": st.heat_mode,
                "offset": s.heat_offset,
                "reason": s.heat_reason,
                "safety": s.heat_safety,
                "indoor_c": s.indoor_c,
                "min_indoor_c": hp.min_indoor_c,
                "max_indoor_c": hp.max_indoor_c,
                "addition_mode": st.addition_mode,
                "addition_on": s.addition_on,
                "addition_controlled": bool(hp.addition_param),
                "plan": [{"start": h.start.isoformat(), "offset": h.offset} for h in s.heat_plan],
            },
            "history": self.history_summary(t),
            "errors": s.errors,
        }

    def history_summary(self, t: datetime, days: int = 7) -> dict:
        from datetime import timedelta
        start = (t - timedelta(days=days - 1)).replace(hour=0, minute=0, second=0, microsecond=0)
        daily = self.history.daily(start)
        month = self.history.daily(t.replace(day=1, hour=0, minute=0, second=0, microsecond=0))
        return {
            "daily": daily,
            "month_kwh": round(sum(d["kwh"] for d in month), 1),
            "month_cost_sek": round(sum(d["cost_sek"] for d in month)),
            "events": self.history.events(8),
        }
