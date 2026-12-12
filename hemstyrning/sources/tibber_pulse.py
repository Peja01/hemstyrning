"""Realtidseffekt från Tibber Pulse via Tibbers GraphQL-websocket.

Kräver ett Tibber-konto med Pulse kopplad och en personlig token från
https://developer.tibber.com. Du behöver inte ha elavtal med Tibber.
"""
from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import AsyncIterator

import httpx
import websockets

log = logging.getLogger(__name__)
API = "https://api.tibber.com/v1-beta/gql"
UA = "hemstyrning/0.1"

SUBSCRIPTION = """subscription($homeId: ID!) {
  liveMeasurement(homeId: $homeId) {
    timestamp power powerProduction accumulatedConsumptionLastHour
    currentL1 currentL2 currentL3
  }
}"""


@dataclass
class LiveReading:
    timestamp: datetime
    power_w: float
    production_w: float
    currents_a: tuple[float | None, float | None, float | None]


def parse(m: dict) -> LiveReading:
    return LiveReading(
        timestamp=datetime.fromisoformat(m["timestamp"]),
        power_w=float(m.get("power") or 0),
        production_w=float(m.get("powerProduction") or 0),
        currents_a=(m.get("currentL1"), m.get("currentL2"), m.get("currentL3")),
    )


async def _ws_url(token: str) -> str:
    async with httpx.AsyncClient(headers={"Authorization": f"Bearer {token}", "User-Agent": UA}) as c:
        r = await c.post(API, json={"query": "{ viewer { websocketSubscriptionUrl } }"}, timeout=20)
        r.raise_for_status()
        return r.json()["data"]["viewer"]["websocketSubscriptionUrl"]


async def stream(token: str, home_id: str) -> AsyncIterator[LiveReading]:
    """Ger mätvärden ungefär varannan sekund. Återansluter vid fel."""
    backoff = 5
    while True:
        try:
            url = await _ws_url(token)
            async with websockets.connect(
                url, subprotocols=["graphql-transport-ws"], user_agent_header=UA
            ) as ws:
                await ws.send(json.dumps({"type": "connection_init", "payload": {"token": token}}))
                await ws.send(json.dumps({
                    "id": "1", "type": "subscribe",
                    "payload": {"query": SUBSCRIPTION, "variables": {"homeId": home_id}},
                }))
                backoff = 5
                async for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "next":
                        yield parse(msg["payload"]["data"]["liveMeasurement"])
                    elif msg.get("type") in ("error", "complete"):
                        raise RuntimeError(f"Tibber: {msg}")
        except Exception as e:  # noqa: BLE001
            log.warning("Pulse-anslutning bröts (%s), försöker igen om %ss", e, backoff)
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 300)
