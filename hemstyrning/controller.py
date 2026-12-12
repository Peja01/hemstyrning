"""Huvudloop: hämtar data, planerar och styr enheterna."""
from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx

from . import peakguard, planner
from .config import Config
from .devices.chargers import ChargeAmps, Charger, DryRunCharger, Zaptec
from .devices.heatpump import MyUplink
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
class State:
    prices: list = field(default_factory=list)
    forecast: list = field(default_factory=list)
    charge_plans: dict = field(default_factory=dict)
    heat_plan: list = field(default_factory=list)
    live: tibber_pulse.LiveReading | None = None
    allocation: dict = field(default_factory=dict)
    sent: dict = field(default_factory=dict)          # namn -> (ampere, tid)
    overrides: dict = field(default_factory=dict)     # namn -> "auto" | "on" | "off"
    heat_offset: int | None = None
    heat_reason: str = ""
    errors: dict = field(default_factory=dict)


class Controller:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.state = State()
        self.tracker = PeakTracker(cfg.tariff)
        STATE_DIR.mkdir(exist_ok=True)
        self.tracker.load(STATE_DIR / "peaks.json")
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
            self.state.overrides[c.name] = "auto"
        self.heatpump = (
            MyUplink(cfg.myuplink_client_id, cfg.myuplink_client_secret, cfg.heatpump.device_id, cfg.dry_run)
            if cfg.myuplink_client_id else None
        )

    # ---- planering ---------------------------------------------------------
    async def replan(self) -> None:
        async with httpx.AsyncClient() as client:
            try:
                self.state.prices = await price_src.fetch_upcoming(client, self.cfg.area, now().date())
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
        self.state.charge_plans = {
            c.name: planner.plan_charging(c, self.state.prices, self.cfg.tariff, t) for c in self.cfg.chargers
        }
        self.state.heat_plan = planner.plan_heat(
            self.cfg.heatpump, self.state.prices, self.state.forecast, self.cfg.tariff, t)

    # ---- effektvakt och laddning --------------------------------------------
    def wants_charge(self, name: str, t: datetime) -> bool:
        mode = self.state.overrides.get(name, "auto")
        if mode != "auto":
            return mode == "on"
        plan = self.state.charge_plans.get(name)
        slot_min = self._slot_minutes()
        return bool(plan and plan.active(t, slot_min))

    def _slot_minutes(self) -> int:
        p = self.state.prices
        return int((p[0].end - p[0].start).total_seconds() // 60) if p else 60

    def compute_allocation(self, t: datetime) -> dict[str, int]:
        live = self.state.live
        chargers_a = {n: (self.state.sent.get(n, (0, None))[0]) for n in self.chargers}
        states = [
            peakguard.ChargerState(c.name, c.phases, c.min_a, c.max_a, c.priority,
                                   self.wants_charge(c.name, t), chargers_a[c.name])
            for c in self.cfg.chargers
        ]
        if live is None:
            # utan mätdata: ladda bara på lägsta ström
            return {s.name: (s.min_a if s.wants_charge else 0) for s in states}
        used, elapsed, remaining = self.tracker.period_status(t)
        chargers_w = sum(s.current_a * 230 * s.phases for s in states)
        budget = peakguard.charger_budget_w(
            counts=counts(self.cfg.tariff, self.tracker.period or t),
            target_kw=self.tracker.effective_target_kw(t),
            used_kwh=used, elapsed_h=elapsed, remaining_h=remaining,
            house_w=live.power_w, chargers_w=chargers_w,
        )
        fuse = peakguard.fuse_headroom_a(self.cfg.tariff.main_fuse_a, live.currents_a, sum(chargers_a.values()))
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
                self.state.errors.pop(name, None)
            except Exception as e:  # noqa: BLE001
                self.state.errors[name] = str(e)
                log.exception("Kunde inte styra %s", name)

    # ---- värmepump --------------------------------------------------------
    async def heat_once(self) -> None:
        step = planner.heat_offset_now(self.state.heat_plan, now())
        if not step:
            return
        self.state.heat_reason = step.reason
        if step.offset == self.state.heat_offset or not self.heatpump:
            self.state.heat_offset = step.offset
            return
        try:
            await self.heatpump.set_point(self.cfg.heatpump.offset_param, step.offset)
            self.state.heat_offset = step.offset
            self.state.errors.pop("nibe", None)
        except Exception as e:  # noqa: BLE001
            self.state.errors["nibe"] = str(e)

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
        s = self.state
        used, elapsed, remaining = self.tracker.period_status(t)
        month = t.strftime("%Y-%m")
        return {
            "time": t.isoformat(),
            "dry_run": self.cfg.dry_run,
            "power_w": s.live.power_w if s.live else None,
            "phase_currents": s.live.currents_a if s.live else None,
            "period": {
                "counts": counts(self.cfg.tariff, self.tracker.period or t),
                "used_kwh": round(used, 3),
                "projected_kw": round(used / elapsed, 2) if elapsed > 0.01 else None,
                "remaining_min": round(remaining * 60),
            },
            "target_kw": self.tracker.effective_target_kw(t),
            "month_peaks_kw": [round(p, 2) for p in self.tracker.month_peaks(month)],
            "month_peak_avg_kw": round(self.tracker.month_peak_kw(month), 2),
            "est_power_fee_sek": round(self.tracker.month_peak_kw(month) * self.cfg.tariff.price_per_kw),
            "prices": [{"start": p.start.isoformat(), "sek": p.sek_per_kwh} for p in s.prices if p.end > t],
            "temps": [{"time": w.time.astimezone(TZ).isoformat(), "c": w.temp_c} for w in s.forecast[:48]],
            "chargers": {
                n: {
                    "mode": s.overrides.get(n),
                    "allocated_a": s.allocation.get(n),
                    "planned_slots": [x.isoformat() for x in p.slots],
                    "deadline": p.deadline.isoformat(),
                }
                for n, p in s.charge_plans.items()
            },
            "heat": {"offset": s.heat_offset, "reason": s.heat_reason,
                     "plan": [{"start": h.start.isoformat(), "offset": h.offset} for h in s.heat_plan]},
            "errors": s.errors,
        }
