"""Startpunkt: python -m hemstyrning.main --config config.yaml"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging

import uvicorn

from .config import load
from .controller import Controller
from .web import create_app


async def _serve(ctrl: Controller, port: int) -> None:
    server = uvicorn.Server(uvicorn.Config(create_app(ctrl), host="0.0.0.0", port=port, log_level="warning"))
    await asyncio.gather(server.serve(), ctrl.run())


async def _list_params(ctrl: Controller) -> None:
    if not ctrl.heatpump:
        raise SystemExit("Sätt MYUPLINK_CLIENT_ID och MYUPLINK_CLIENT_SECRET först.")
    for p in await ctrl.heatpump.points():
        print(json.dumps({k: p.get(k) for k in ("parameterId", "parameterName", "value", "writable", "minValue", "maxValue")}, ensure_ascii=False))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="config.yaml")
    ap.add_argument("--port", type=int, default=8080)
    ap.add_argument("--list-params", action="store_true", help="lista NIBE-parametrar och avsluta")
    a = ap.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    ctrl = Controller(load(a.config))
    asyncio.run(_list_params(ctrl) if a.list_params else _serve(ctrl, a.port))


if __name__ == "__main__":
    main()
