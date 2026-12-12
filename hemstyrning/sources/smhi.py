"""Temperaturprognos från SMHI:s öppna API (SNOW1gv1, ersatte PMP3gv2 under 2026)."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

import httpx

URL = (
    "https://opendata-download-metfcst.smhi.se/api/category/snow1g/version/1"
    "/geotype/point/lon/{lon:.6f}/lat/{lat:.6f}/data.json"
)


@dataclass(frozen=True)
class WeatherPoint:
    time: datetime
    temp_c: float
    wind_ms: float | None = None


def parse(payload: dict) -> list[WeatherPoint]:
    out = []
    for entry in payload.get("timeSeries", []):
        data = entry.get("data", {})
        if "air_temperature" not in data:
            continue
        t = datetime.fromisoformat(entry["time"].replace("Z", "+00:00"))
        out.append(WeatherPoint(t, float(data["air_temperature"]), data.get("wind_speed")))
    return out


async def fetch(client: httpx.AsyncClient, lat: float, lon: float) -> list[WeatherPoint]:
    r = await client.get(URL.format(lat=lat, lon=lon), timeout=20)
    r.raise_for_status()
    return parse(r.json())


def temp_at(forecast: list[WeatherPoint], when: datetime) -> float | None:
    """Temperatur från prognospunkten närmast i tid."""
    if not forecast:
        return None
    return min(forecast, key=lambda w: abs((w.time - when).total_seconds())).temp_c
