"""Konfiguration som läses från en YAML-fil (se config.example.yaml)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import time
from pathlib import Path

import yaml


@dataclass
class TariffConfig:
    """Effektavgiftens regler. Standardvärden är en gissning på E.ON:s modell
    (högsta timme per dag, dagtid, vintermånader, snitt av N toppar per månad).
    Justera mot din nätfaktura."""

    measure_minutes: int = 60            # mätperiod: 60 (timme) eller 15 (kvart)
    window_start: time = time(6, 0)      # effekt räknas bara inom detta fönster
    window_end: time = time(22, 0)
    weekdays_only: bool = False
    months: list[int] = field(default_factory=lambda: [11, 12, 1, 2, 3])
    peaks_per_month: int = 3             # snitt av de N högsta dygnstopparna
    one_peak_per_day: bool = True
    price_per_kw: float = 60.0           # kr/kW och månad (bara för uppskattning)
    target_kw: float = 6.0               # tak som effektvakten försöker hålla
    main_fuse_a: int = 20                # huvudsäkring, hård gräns per fas


@dataclass
class ChargerConfig:
    name: str
    type: str                            # "zaptec" eller "chargeamps"
    car: str = ""                        # bilens namn i gränssnittet
    id: str = ""                         # laddar-id (tomt = första hittade)
    connector: int = 1                   # Charge Amps connector-id
    phases: int = 3
    min_a: int = 6
    max_a: int = 16
    priority: int = 1                    # lägre = får ström först
    energy_kwh: float = 20.0             # energi som ska laddas per natt
    ready_by: time = time(7, 0)


@dataclass
class HeatPumpConfig:
    type: str = "myuplink"
    device_id: str = ""                  # tomt = första enheten i kontot
    offset_param: str = "47011"          # parameter-id för värmekurvans förskjutning
    min_offset: int = -3
    max_offset: int = 2
    preheat_below_c: float = 5.0         # förvärm bara när det är kallare än så
    # innetemperatur (rumsgivare BT50 på många NIBE-modeller)
    indoor_temp_param: str = "40033"
    min_indoor_c: float = 20.0           # får aldrig gå under detta
    max_indoor_c: float = 23.0           # förvärm inte över detta
    # elpatron (tillsatsvärme)
    addition_param: str = ""             # parameter för max eleffekt till elpatronen
    addition_on_value: float = 9         # värde när elpatronen får gå (t.ex. kW eller steg)
    addition_off_value: float = 0        # värde när elpatronen är blockerad


@dataclass
class Config:
    area: str = "SE2"
    lat: float = 63.18                   # Östersund som exempel
    lon: float = 14.64
    dry_run: bool = True                 # skriv inget till enheterna förrän du slår av detta
    grid_fee_ore: float = 0.0            # rörlig nätavgift öre/kWh (påverkar inte rangordning)
    charging_capacity_kw: float = 11.0   # hur mycket laddarna får dra tillsammans enligt planen
    tariff: TariffConfig = field(default_factory=TariffConfig)
    chargers: list[ChargerConfig] = field(default_factory=list)
    heatpump: HeatPumpConfig = field(default_factory=HeatPumpConfig)
    # hemligheter läses från miljövariabler
    tibber_token: str = ""
    tibber_home_id: str = ""
    zaptec_user: str = ""
    zaptec_password: str = ""
    chargeamps_user: str = ""
    chargeamps_password: str = ""
    chargeamps_api_key: str = ""
    myuplink_client_id: str = ""
    myuplink_client_secret: str = ""


def _t(v) -> time:
    if isinstance(v, time):
        return v
    if isinstance(v, int):  # YAML kan tolka 07:00 som sexagesimalt heltal
        return time(v // 60, v % 60)
    h, m = str(v).split(":")
    return time(int(h), int(m))


def load(path: str | Path) -> Config:
    raw = yaml.safe_load(Path(path).read_text()) or {}
    tariff = raw.pop("tariff", {}) or {}
    for k in ("window_start", "window_end"):
        if k in tariff:
            tariff[k] = _t(tariff[k])
    chargers = []
    for c in raw.pop("chargers", []) or []:
        if "ready_by" in c:
            c["ready_by"] = _t(c["ready_by"])
        chargers.append(ChargerConfig(**c))
    hp = HeatPumpConfig(**(raw.pop("heatpump", {}) or {}))
    cfg = Config(tariff=TariffConfig(**tariff), chargers=chargers, heatpump=hp, **raw)
    for name in (
        "tibber_token", "tibber_home_id", "zaptec_user", "zaptec_password",
        "chargeamps_user", "chargeamps_password", "chargeamps_api_key",
        "myuplink_client_id", "myuplink_client_secret",
    ):
        env = os.environ.get(name.upper())
        if env:
            setattr(cfg, name, env)
    return cfg
