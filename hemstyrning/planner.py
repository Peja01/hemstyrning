"""Planerare: väljer laddperioder och värmepumpens förskjutning utifrån pris,
effekttariff och väderprognos. Ren logik utan nätverk, så den går att testa."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from .config import ChargerConfig, HeatPumpConfig, TariffConfig
from .sources.prices import PriceSlot
from .sources.smhi import WeatherPoint, temp_at
from .tariff import counts

VOLT = 230.0


def next_deadline(now: datetime, ready_by) -> datetime:
    d = now.replace(hour=ready_by.hour, minute=ready_by.minute, second=0, microsecond=0)
    return d if d > now else d + timedelta(days=1)


@dataclass
class ChargePlan:
    charger: str
    slots: list[datetime]       # starttider för perioder där laddning ska ske
    deadline: datetime
    hours_needed: float

    def active(self, now: datetime, slot_minutes: int) -> bool:
        return any(s <= now < s + timedelta(minutes=slot_minutes) for s in self.slots)


def plan_charging(
    charger: ChargerConfig,
    prices: list[PriceSlot],
    tariff: TariffConfig,
    now: datetime,
    tariff_penalty_sek: float = 0.5,
    energy_kwh: float | None = None,
) -> ChargePlan:
    """Väljer de billigaste perioderna före deadline. Perioder som räknas in i
    effektavgiften får ett påslag så att natt/helg föredras vid lika pris."""
    deadline = next_deadline(now, charger.ready_by)
    kw = charger.max_a * VOLT * charger.phases / 1000
    need_h = (charger.energy_kwh if energy_kwh is None else energy_kwh) / kw
    candidates = [p for p in prices if p.end > now and p.start < deadline]

    def cost(p: PriceSlot) -> float:
        return p.sek_per_kwh + (tariff_penalty_sek if counts(tariff, p.start) else 0.0)

    chosen, got_h = [], 0.0
    for p in sorted(candidates, key=lambda p: (cost(p), p.start)):
        if got_h >= need_h - 1e-9:
            break
        chosen.append(p.start)
        got_h += (p.end - max(p.start, now)).total_seconds() / 3600
    return ChargePlan(charger.name, sorted(chosen), deadline, need_h)


@dataclass
class HeatStep:
    start: datetime
    offset: int
    reason: str


def plan_heat(
    hp: HeatPumpConfig,
    prices: list[PriceSlot],
    forecast: list[WeatherPoint],
    tariff: TariffConfig,
    now: datetime,
) -> list[HeatStep]:
    """Förskjutning av värmekurvan per prisperiod.

    Billigaste fjärdedelen: höj (förvärm), mest om det är kallt ute.
    Dyraste fjärdedelen: sänk, men mindre när det är riktigt kallt så att
    huset inte hinner kallna och pumpen sedan går på elpatron."""
    upcoming = [p for p in prices if p.end > now]
    if not upcoming:
        return []
    ranked = sorted(p.sek_per_kwh for p in upcoming)
    low = ranked[len(ranked) // 4]
    high = ranked[(len(ranked) * 3) // 4]
    spread = ranked[-1] - ranked[0]
    steps = []
    for p in upcoming:
        temp = temp_at(forecast, p.start)
        cold = temp is not None and temp < hp.preheat_below_c
        very_cold = temp is not None and temp < -15
        if spread < 0.10:
            off, why = 0, "liten prisskillnad"
        elif p.sek_per_kwh <= low:
            off, why = (hp.max_offset, "billigt och kallt: förvärmer") if cold else (1, "billigt")
            if counts(tariff, p.start) and off > 1:
                off, why = 1, "billigt men i effektfönster"
        elif p.sek_per_kwh >= high:
            off, why = (-1, "dyrt men mycket kallt") if very_cold else (hp.min_offset, "dyrt")
        else:
            off, why = 0, "normalpris"
        off = max(hp.min_offset, min(hp.max_offset, off))
        steps.append(HeatStep(p.start, off, f"{why} ({p.sek_per_kwh:.2f} kr" + (f", {temp:.0f}°C)" if temp is not None else ")")))
    return steps


def heat_offset_now(steps: list[HeatStep], now: datetime) -> HeatStep | None:
    current = [s for s in steps if s.start <= now]
    return current[-1] if current else None
