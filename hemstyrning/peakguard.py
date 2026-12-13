"""Effektvakt: räknar ut hur mycket ström laddarna får ta just nu."""
from __future__ import annotations

from dataclasses import dataclass

VOLT = 230.0


@dataclass
class ChargerState:
    name: str
    phases: int
    min_a: int
    max_a: int
    priority: int
    wants_charge: bool      # enligt planen (billig period) eller manuell överstyrning
    current_a: float = 0.0  # vad den drar nu (för att räkna bort från husets last)


def charger_budget_w(
    *,
    counts: bool,
    target_kw: float,
    used_kwh: float,
    elapsed_h: float,
    remaining_h: float,
    house_w: float,
    chargers_w: float,
    margin: float = 0.95,
) -> float | None:
    """Effekt (W) som laddarna tillsammans får använda resten av perioden.
    None = ingen effektgräns (perioden räknas inte i tariffen)."""
    if not counts:
        return None
    total_h = elapsed_h + remaining_h
    budget_kwh = target_kw * total_h * margin - used_kwh
    rest_h = max(remaining_h, 1 / 60)
    allowed_w = budget_kwh / rest_h * 1000
    base_w = max(0.0, house_w - chargers_w)
    return max(0.0, allowed_w - base_w)


EXPORT_VOLT = 250.0  # hellre för hög: då antas faserna köpa mer än de gör


def phase_import_a(phase_currents: tuple, export_w: float = 0.0) -> list[float]:
    """Övre gräns för nätström in per fas. Pulse mäter utan riktning, men när den visar export
    kan högst summa(ström) - export/U vara köp. Solel innanför säkringen ger alltså mer utrymme."""
    known = [c for c in phase_currents if c is not None]
    if not known or export_w <= 0 or any(c < 0 for c in known):
        return known
    bound = max(0.0, sum(known) - export_w / EXPORT_VOLT)
    return [min(c, bound) for c in known]


def fuse_headroom_a(fuse_a: int, phase_currents: tuple, chargers_a: float, margin_a: float = 1.0,
                    export_w: float = 0.0) -> float | None:
    """Hur många ampere laddarna får ta per fas utan att nätströmmen går över huvudsäkringen."""
    known = phase_import_a(phase_currents, export_w)
    if not known:
        return None
    base = max(known) - chargers_a
    return max(0.0, fuse_a - margin_a - base)


def allocate(chargers: list[ChargerState], budget_w: float | None, fuse_a: float | None) -> dict[str, int]:
    """Fördelar budgeten i prioritetsordning. 0 = pausa laddaren."""
    out: dict[str, int] = {}
    remaining_w = float("inf") if budget_w is None else budget_w
    for c in sorted(chargers, key=lambda c: c.priority):
        if not c.wants_charge:
            out[c.name] = 0
            continue
        amps = min(c.max_a, remaining_w / (VOLT * c.phases))
        if fuse_a is not None:
            amps = min(amps, fuse_a)
        amps = int(amps)
        if amps < c.min_a:
            out[c.name] = 0
            continue
        out[c.name] = amps
        remaining_w -= amps * VOLT * c.phases
        if fuse_a is not None:
            fuse_a -= amps
    return out
