"""Laddboxar: Zaptec Go (Zaptec Cloud API) och Charge Amps Halo (Charge Amps eAPI).

Gemensamt gränssnitt: set_current(amps), där 0 betyder pausa laddningen.
"""
from __future__ import annotations

import logging
import time
from typing import Protocol

import httpx

log = logging.getLogger(__name__)


class Charger(Protocol):
    name: str

    async def set_current(self, amps: int) -> None: ...
    async def status(self) -> dict: ...


class DryRunCharger:
    """Loggar bara vad som skulle ha skickats."""

    def __init__(self, inner: Charger):
        self.inner, self.name = inner, inner.name

    async def set_current(self, amps: int) -> None:
        log.info("[torrkörning] %s -> %s A", self.name, amps)

    async def status(self) -> dict:
        try:
            return await self.inner.status()
        except Exception as e:  # noqa: BLE001
            return {"error": str(e)}


class Zaptec:
    API = "https://api.zaptec.com"
    CMD_STOP_FINAL = 506
    CMD_RESUME = 507

    def __init__(self, name: str, user: str, password: str, charger_id: str = ""):
        self.name, self._user, self._pw, self._id = name, user, password, charger_id
        self._token, self._exp = "", 0.0
        self._paused = False
        self._c = httpx.AsyncClient(base_url=self.API, timeout=20)

    async def _auth(self) -> dict:
        if time.time() > self._exp - 60:
            r = await self._c.post("/oauth/token", data={
                "grant_type": "password", "username": self._user, "password": self._pw})
            r.raise_for_status()
            d = r.json()
            self._token, self._exp = d["access_token"], time.time() + d.get("expires_in", 3600)
        return {"Authorization": f"Bearer {self._token}"}

    async def _charger_id(self) -> str:
        if not self._id:
            r = await self._c.get("/api/chargers", headers=await self._auth())
            r.raise_for_status()
            self._id = r.json()["Data"][0]["Id"]
        return self._id

    async def set_current(self, amps: int) -> None:
        cid, h = await self._charger_id(), await self._auth()
        if amps <= 0:
            if not self._paused:
                (await self._c.post(f"/api/chargers/{cid}/sendCommand/{self.CMD_STOP_FINAL}", headers=h)).raise_for_status()
                self._paused = True
            return
        r = await self._c.post(f"/api/chargers/{cid}/update", headers=h, json={"maxChargeCurrent": amps})
        r.raise_for_status()
        if self._paused:
            await self._c.post(f"/api/chargers/{cid}/sendCommand/{self.CMD_RESUME}", headers=h)
            self._paused = False

    async def status(self) -> dict:
        cid, h = await self._charger_id(), await self._auth()
        r = await self._c.get(f"/api/chargers/{cid}/state", headers=h)
        r.raise_for_status()
        return {"id": cid, "observations": len(r.json())}


class ChargeAmps:
    """Kräver API-nyckel som man begär hos Charge Amps support."""

    API = "https://eapi.charge.space/api/v5"

    def __init__(self, name: str, email: str, password: str, api_key: str, charge_point_id: str = "", connector: int = 1):
        self.name, self._email, self._pw, self._key = name, email, password, api_key
        self._cp, self._conn = charge_point_id, connector
        self._token, self._exp = "", 0.0
        self._c = httpx.AsyncClient(timeout=20)

    async def _auth(self) -> dict:
        if time.time() > self._exp - 60:
            r = await self._c.post(f"{self.API}/auth/login", headers={"apiKey": self._key},
                                   json={"email": self._email, "password": self._pw})
            r.raise_for_status()
            self._token, self._exp = r.json()["token"], time.time() + 3000
        return {"apiKey": self._key, "Authorization": f"Bearer {self._token}"}

    async def _cp_id(self) -> str:
        if not self._cp:
            r = await self._c.get(f"{self.API}/chargepoints/owned", headers=await self._auth())
            r.raise_for_status()
            self._cp = r.json()[0]["id"]
        return self._cp

    async def set_current(self, amps: int) -> None:
        cp, h = await self._cp_id(), await self._auth()
        url = f"{self.API}/chargepoints/{cp}/connectors/{self._conn}/settings"
        r = await self._c.get(url, headers=h)
        r.raise_for_status()
        s = r.json()
        s["mode"] = "On" if amps > 0 else "Off"
        if amps > 0:
            s["maxCurrent"] = amps
        (await self._c.put(url, headers=h, json=s)).raise_for_status()

    async def status(self) -> dict:
        cp, h = await self._cp_id(), await self._auth()
        r = await self._c.get(f"{self.API}/chargepoints/{cp}/status", headers=h)
        r.raise_for_status()
        return r.json()
