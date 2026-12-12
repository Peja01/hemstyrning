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
    kw: dict = None             # starttid -> planerad effekt (kW)
    energy_kwh: float = 0.0     # planerad energi
    need_kwh: float = 0.0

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


def plan_charging_all(
    chargers: list[ChargerConfig],
    prices: list[PriceSlot],
    tariff: TariffConfig,
    now: datetime,
    capacity_kw: float,
    priority: str | None = None,
    energy: dict[str, float] | None = None,
    tariff_penalty_sek: float = 0.5,
) -> dict[str, ChargePlan]:
    """Planerar alla laddare tillsammans. Den prioriterade bilen planeras först och
    får de billigaste perioderna. Övriga får det som finns kvar av den gemensamma
    kapaciteten (så att bilarna inte planeras fullt samtidigt över effekttaket)."""
    order = sorted(chargers, key=lambda c: (c.name != priority, c.priority))
    left: dict[datetime, float] = {}
    plans: dict[str, ChargePlan] = {}

    def cost(p: PriceSlot) -> float:
        return p.sek_per_kwh + (tariff_penalty_sek if counts(tariff, p.start) else 0.0)

    for c in order:
        deadline = next_deadline(now, c.ready_by)
        need = (energy or {}).get(c.name, c.energy_kwh)
        max_kw = c.max_a * VOLT * c.phases / 1000
        min_kw = c.min_a * VOLT * c.phases / 1000
        got, kw = 0.0, {}
        cands = [p for p in prices if p.end > now and p.start < deadline]
        for p in sorted(cands, key=lambda p: (cost(p), p.start)):
            if got >= need - 1e-6:
                break
            avail = min(max_kw, left.get(p.start, capacity_kw))
            if avail < min_kw:
                continue
            hours = (p.end - max(p.start, now)).total_seconds() / 3600
            take = min(avail, (need - got) / hours) if hours > 0 else 0
            take = max(take, min_kw)
            kw[p.start] = round(take, 2)
            left[p.start] = left.get(p.start, capacity_kw) - take
            got += take * hours
        plans[c.name] = ChargePlan(c.name, sorted(kw), deadline, need / max_kw, kw, round(got, 1), need)
    return plans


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
            off, why = 0, "Liten prisskillnad, värmer som vanligt"
        elif p.sek_per_kwh <= low:
            off, why = (hp.max_offset, "Billigt och kallt: förvärmer huset") if cold else (1, "Billigt: höjer värmen lite")
            if counts(tariff, p.start) and off > 1:
                off, why = 1, "Billigt, men inom effekttiden: höjer lite"
        elif p.sek_per_kwh >= high:
            off, why = (-1, "Dyrt men mycket kallt: sänker bara lite") if very_cold else (hp.min_offset, "Dyrt: sänker värmen en stund")
        else:
            off, why = 0, "Normalpris: värmer som vanligt"
        off = max(hp.min_offset, min(hp.max_offset, off))
        extra = f"{p.sek_per_kwh:.2f} kr/kWh".replace(".", ",") + (f", {temp:.0f} °C ute" if temp is not None else "")
        steps.append(HeatStep(p.start, off, f"{why} ({extra})."))
    return steps


def heat_offset_now(steps: list[HeatStep], now: datetime) -> HeatStep | None:
    current = [s for s in steps if s.start <= now]
    return current[-1] if current else None


@dataclass
class HeatDecision:
    offset: int
    addition_on: bool
    reason: str
    safety: bool = False


def _sv(v: float) -> str:
    return f"{v:.1f}".replace(".", ",")


def heat_decision(
    hp: HeatPumpConfig,
    planned: HeatStep | None,
    indoor_c: float | None,
    mode: str = "auto",            # "auto" eller "komfort" (sänker aldrig)
    addition_mode: str = "auto",   # "auto", "on" eller "off"
    peak_tight: bool = False,
) -> HeatDecision:
    """Slår ihop prisplanen med innetemperaturen. Lägsta innetemperatur går alltid
    före pris och effekt: under gränsen höjs värmen och elpatronen får gå."""
    offset = planned.offset if planned else 0
    reason = planned.reason if planned else "Inga priser ännu: värmer som vanligt."
    if mode == "komfort" and offset < 0:
        offset, reason = 0, "Komfortläge: sänker inte värmen."
    if indoor_c is not None:
        if indoor_c < hp.min_indoor_c:
            return HeatDecision(hp.max_offset, True,
                                f"Inne är det {_sv(indoor_c)} °C, under lägsta {_sv(hp.min_indoor_c)} °C: värmer och tillåter elpatronen.", True)
        if indoor_c < hp.min_indoor_c + 0.5 and offset < 0:
            offset, reason = 0, f"Inne är det {_sv(indoor_c)} °C, nära lägsta gränsen: sänker inte värmen."
        elif indoor_c > hp.max_indoor_c and offset > 0:
            offset, reason = 0, f"Inne är det {_sv(indoor_c)} °C, varmt nog: förvärmer inte."
    if addition_mode in ("on", "off"):
        add = addition_mode == "on"
    else:
        add = not (peak_tight or offset < 0)
    return HeatDecision(offset, add, reason)
