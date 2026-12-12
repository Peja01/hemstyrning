"""Effekttariff: mäter medeleffekt per mätperiod och håller koll på månadens toppar."""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

from .config import TariffConfig


def period_start(ts: datetime, minutes: int) -> datetime:
    m = (ts.hour * 60 + ts.minute) // minutes * minutes
    return ts.replace(hour=m // 60, minute=m % 60, second=0, microsecond=0)


def counts(cfg: TariffConfig, ts: datetime) -> bool:
    """Räknas en period som startar vid ts in i effektavgiften?"""
    if cfg.months and ts.month not in cfg.months:
        return False
    if cfg.weekdays_only and ts.weekday() >= 5:
        return False
    t = ts.time()
    if cfg.window_start <= cfg.window_end:
        return cfg.window_start <= t < cfg.window_end
    return t >= cfg.window_start or t < cfg.window_end


@dataclass
class PeakTracker:
    cfg: TariffConfig
    period: datetime | None = None
    energy_wh: float = 0.0
    last_ts: datetime | None = None
    last_w: float = 0.0
    daily_peaks: dict[str, float] = field(default_factory=dict)   # "YYYY-MM-DD" -> kW
    all_peaks: list[tuple[str, float]] = field(default_factory=list)  # om flera per dag räknas

    # ---- inmatning --------------------------------------------------------
    def add(self, ts: datetime, power_w: float) -> None:
        start = period_start(ts, self.cfg.measure_minutes)
        if self.period is None:
            self.period, self.last_ts, self.last_w = start, ts, power_w
            return
        if start != self.period:
            # fördela tiden fram till periodgränsen på den gamla perioden
            boundary = self.period + timedelta(minutes=self.cfg.measure_minutes)
            self.energy_wh += self.last_w * max(0, (boundary - self.last_ts).total_seconds()) / 3600
            self._close_period()
            self.period, self.energy_wh, self.last_ts = start, 0.0, max(boundary, start)
        self.energy_wh += self.last_w * max(0, (ts - self.last_ts).total_seconds()) / 3600
        self.last_ts, self.last_w = ts, power_w

    def _close_period(self) -> None:
        kw = self.energy_wh / 1000 / (self.cfg.measure_minutes / 60)
        if not counts(self.cfg, self.period):
            return
        day = self.period.date().isoformat()
        if self.cfg.one_peak_per_day:
            self.daily_peaks[day] = max(self.daily_peaks.get(day, 0.0), kw)
        else:
            self.all_peaks.append((day, kw))

    # ---- frågor -----------------------------------------------------------
    def month_peaks(self, month: str) -> list[float]:
        src = self.daily_peaks.items() if self.cfg.one_peak_per_day else self.all_peaks
        vals = sorted((kw for d, kw in src if d.startswith(month)), reverse=True)
        return vals[: self.cfg.peaks_per_month]

    def month_peak_kw(self, month: str) -> float:
        p = self.month_peaks(month)
        return sum(p) / len(p) if p else 0.0

    def effective_target_kw(self, now: datetime) -> float:
        """Om månaden redan har toppar över taket finns ingen vinst i att hålla
        sig långt under den lägsta av dem: höj målet till den nivån."""
        peaks = self.month_peaks(now.strftime("%Y-%m"))
        if len(peaks) >= self.cfg.peaks_per_month:
            return max(self.cfg.target_kw, peaks[-1])
        return self.cfg.target_kw

    def period_status(self, now: datetime) -> tuple[float, float, float]:
        """(förbrukad energi kWh, förfluten tid h, återstående tid h) i aktuell period."""
        start = self.period or period_start(now, self.cfg.measure_minutes)
        total_h = self.cfg.measure_minutes / 60
        elapsed_h = min(total_h, max(0.0, (now - start).total_seconds() / 3600))
        live_wh = self.last_w * max(0, (now - self.last_ts).total_seconds()) / 3600 if self.last_ts else 0
        return (self.energy_wh + live_wh) / 1000, elapsed_h, total_h - elapsed_h

    # ---- lagring ----------------------------------------------------------
    def save(self, path: Path) -> None:
        path.write_text(json.dumps({"daily_peaks": self.daily_peaks, "all_peaks": self.all_peaks}))

    def load(self, path: Path) -> None:
        if path.exists():
            d = json.loads(path.read_text())
            self.daily_peaks = d.get("daily_peaks", {})
            self.all_peaks = [tuple(x) for x in d.get("all_peaks", [])]
