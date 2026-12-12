"""Webbgränssnitt: status, plan och inställningar."""
from __future__ import annotations

from pathlib import Path

from fastapi import Body, FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse

from . import controller as ctl

STATIC = Path(__file__).parent / "static"
PAGE = (STATIC / "index.html").read_text(encoding="utf-8")


def create_app(ctrl: ctl.Controller) -> FastAPI:
    app = FastAPI(title="Hemstyrning")

    @app.get("/api/status")
    def status() -> dict:
        return ctrl.snapshot()

    @app.post("/api/settings")
    def settings(data: dict = Body(...)) -> dict:
        try:
            ctrl.update_settings(data)
        except (ValueError, TypeError) as e:
            raise HTTPException(400, str(e)) from e
        ctrl.apply_heat_decision(ctl.now())
        return {"ok": True}

    @app.post("/api/charger/{name}/{mode}")
    def override(name: str, mode: str) -> dict:
        if name not in ctrl.chargers or mode not in ("auto", "on", "off"):
            raise HTTPException(404)
        ctrl.update_settings({"charger_mode": {name: mode}})
        return {"ok": True}

    @app.post("/api/replan")
    async def replan() -> dict:
        await ctrl.replan()
        return {"ok": True}

    @app.get("/manifest.webmanifest")
    def manifest() -> FileResponse:
        return FileResponse(STATIC / "manifest.webmanifest", media_type="application/manifest+json")

    @app.get("/icon.svg")
    def icon() -> FileResponse:
        return FileResponse(STATIC / "icon.svg", media_type="image/svg+xml")

    @app.get("/", response_class=HTMLResponse)
    def index() -> str:
        return PAGE

    return app
