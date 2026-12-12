"""Webbgränssnitt: status, plan och inställningar."""
from __future__ import annotations

from pathlib import Path

from fastapi import Body, FastAPI, HTTPException
from fastapi.responses import FileResponse, HTMLResponse, Response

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

    @app.get("/api/history")
    def history(days: int = 30) -> dict:
        from datetime import timedelta
        t = ctl.now()
        return {"daily": ctrl.history.daily(t - timedelta(days=days)),
                "quarters": ctrl.history.quarters(t - timedelta(days=1)),
                "events": ctrl.history.events(100)}

    @app.get("/api/export/{table}.csv")
    def export(table: str, start: str = "2000-01-01", end: str = "2100-01-01") -> Response:
        try:
            text = ctrl.history.export_csv(table, start, end)
        except ValueError as e:
            raise HTTPException(404, str(e)) from e
        return Response("\ufeff" + text, media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{table}.csv"'})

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
