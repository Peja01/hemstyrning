"""NIBE via myUplink API. Att skriva parametrar kräver myUplink Premium (Manage).

Skapa en app på https://dev.myuplink.com för att få client id och secret.
Vilken parameter som styr värmekurvans förskjutning beror på modell
(t.ex. 47011 på många F-serie-pumpar). Kör `python -m hemstyrning.main --list-params`
för att se vilka parametrar din pump har.
"""
from __future__ import annotations

import logging
import time

import httpx

log = logging.getLogger(__name__)


class MyUplink:
    API = "https://api.myuplink.com"

    def __init__(self, client_id: str, client_secret: str, device_id: str = "", dry_run: bool = True):
        self._cid, self._sec, self._dev, self.dry_run = client_id, client_secret, device_id, dry_run
        self._token, self._exp = "", 0.0
        self._c = httpx.AsyncClient(base_url=self.API, timeout=20)

    async def _auth(self) -> dict:
        if time.time() > self._exp - 60:
            r = await self._c.post("/oauth/token", data={
                "grant_type": "client_credentials", "client_id": self._cid,
                "client_secret": self._sec, "scope": "READSYSTEM WRITESYSTEM"})
            r.raise_for_status()
            d = r.json()
            self._token, self._exp = d["access_token"], time.time() + d.get("expires_in", 3600)
        return {"Authorization": f"Bearer {self._token}"}

    async def device_id(self) -> str:
        if not self._dev:
            r = await self._c.get("/v2/systems/me", headers=await self._auth())
            r.raise_for_status()
            self._dev = r.json()["systems"][0]["devices"][0]["id"]
        return self._dev

    async def points(self) -> list[dict]:
        r = await self._c.get(f"/v2/devices/{await self.device_id()}/points", headers=await self._auth())
        r.raise_for_status()
        return r.json()

    async def set_point(self, param: str, value: float) -> None:
        if self.dry_run:
            log.info("[torrkörning] NIBE %s -> %s", param, value)
            return
        r = await self._c.patch(f"/v2/devices/{await self.device_id()}/points",
                                headers=await self._auth(), json={param: value})
        if r.status_code == 403:
            raise PermissionError("myUplink nekade skrivning. Kräver Premium/Manage-abonnemang.")
        r.raise_for_status()
