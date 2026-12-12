"""Spotpriser för elområde (SE1–SE4) från elprisetjustnu.se.

Fungerar utan Tibber-avtal. Priserna är i kr/kWh exkl. moms och påslag,
vilket räcker för att rangordna billiga och dyra perioder.
Sedan oktober 2025 kommer priserna i 15-minutersperioder.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, timedelta

import httpx

BASE = "https://www.elprisetjustnu.se/api/v1/prices"


@dataclass(frozen=True)
class PriceSlot:
    start: datetime
    end: datetime
    sek_per_kwh: float


def parse(payload: list[dict]) -> list[PriceSlot]:
    return [
        PriceSlot(
            start=datetime.fromisoformat(p["time_start"]),
            end=datetime.fromisoformat(p["time_end"]),
            sek_per_kwh=float(p["SEK_per_kWh"]),
        )
        for p in payload
    ]


async def fetch_day(client: httpx.AsyncClient, day: date, area: str) -> list[PriceSlot]:
    url = f"{BASE}/{day:%Y}/{day:%m-%d}_{area}.json"
    r = await client.get(url, timeout=20)
    if r.status_code == 404:  # morgondagens priser publiceras ca 13:00
        return []
    r.raise_for_status()
    return parse(r.json())


async def fetch_upcoming(client: httpx.AsyncClient, area: str, today: date | None = None) -> list[PriceSlot]:
    today = today or date.today()
    slots = await fetch_day(client, today, area)
    slots += await fetch_day(client, today + timedelta(days=1), area)
    return sorted(slots, key=lambda s: s.start)
