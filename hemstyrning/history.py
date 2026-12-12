"""Loggning av elpriser, förbrukning och styrhändelser i en SQLite-databas (data/historik.db).

- prices:   alla spotpriser som hämtats (per kvart eller timme)
- power:    medeleffekt per minut från Pulse, med fasströmmar
- energy:   förbrukning per kvart, med spotpris och beräknad kostnad
- events:   vad appen skickade till laddare och värmepump, och varför
"""
from __future__ import annotations

import csv
import io
import sqlite3
from datetime import datetime, timedelta
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS prices (area TEXT, start TEXT, end TEXT, sek_per_kwh REAL, PRIMARY KEY (area, start));
CREATE TABLE IF NOT EXISTS power (minute TEXT PRIMARY KEY, avg_w REAL, max_w REAL, l1_a REAL, l2_a REAL, l3_a REAL, samples INTEGER);
CREATE TABLE IF NOT EXISTS energy (start TEXT PRIMARY KEY, kwh REAL, avg_kw REAL, sek_per_kwh REAL, cost_sek REAL);
CREATE TABLE IF NOT EXISTS events (ts TEXT, device TEXT, action TEXT, value TEXT, reason TEXT);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
"""

QUARTER = 15


def _minute(ts: datetime) -> datetime:
    return ts.replace(second=0, microsecond=0)


def _quarter(ts: datetime) -> datetime:
    return ts.replace(minute=ts.minute // QUARTER * QUARTER, second=0, microsecond=0)


class History:
    def __init__(self, path: Path | str):
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.executescript(SCHEMA)
        self._min: datetime | None = None
        self._min_vals: list[tuple[float, tuple]] = []
        self._q: datetime | None = None
        self._q_wh = 0.0
        self._last_ts: datetime | None = None
        self._last_w = 0.0
        self.area = ""

    # ---- priser -------------------------------------------------------------
    def log_prices(self, area: str, slots) -> None:
        self.area = area
        self.db.executemany(
            "INSERT OR REPLACE INTO prices VALUES (?,?,?,?)",
            [(area, s.start.isoformat(), s.end.isoformat(), s.sek_per_kwh) for s in slots])
        self.db.commit()

    def price_at(self, ts: datetime) -> float | None:
        row = self.db.execute(
            "SELECT sek_per_kwh FROM prices WHERE start <= ? AND end > ? ORDER BY start DESC LIMIT 1",
            (ts.isoformat(), ts.isoformat())).fetchone()
        return row[0] if row else None

    # ---- förbrukning ----------------------------------------------------------
    def add_reading(self, ts: datetime, power_w: float, currents=(None, None, None)) -> None:
        m, q = _minute(ts), _quarter(ts)
        if self._min is not None and m != self._min:
            self._flush_minute()
        self._min = m
        self._min_vals.append((power_w, tuple(currents)))

        if self._q is None:
            self._q, self._last_ts, self._last_w = q, ts, power_w
            return
        if q != self._q:
            boundary = self._q + timedelta(minutes=QUARTER)
            self._q_wh += self._last_w * max(0, (boundary - self._last_ts).total_seconds()) / 3600
            self._flush_quarter()
            self._q, self._q_wh, self._last_ts = q, 0.0, max(boundary, q)
        self._q_wh += self._last_w * max(0, (ts - self._last_ts).total_seconds()) / 3600
        self._last_ts, self._last_w = ts, power_w

    def _flush_minute(self) -> None:
        vals = self._min_vals
        if not vals:
            return
        ws = [v[0] for v in vals]

        def avg(i):
            xs = [v[1][i] for v in vals if v[1][i] is not None]
            return sum(xs) / len(xs) if xs else None

        self.db.execute("INSERT OR REPLACE INTO power VALUES (?,?,?,?,?,?,?)",
                        (self._min.isoformat(), sum(ws) / len(ws), max(ws), avg(0), avg(1), avg(2), len(ws)))
        self.db.commit()
        self._min_vals = []

    def _flush_quarter(self) -> None:
        kwh = self._q_wh / 1000
        price = self.price_at(self._q)
        self.db.execute("INSERT OR REPLACE INTO energy VALUES (?,?,?,?,?)",
                        (self._q.isoformat(), round(kwh, 4), round(kwh * 60 / QUARTER, 3), price,
                         round(kwh * price, 4) if price is not None else None))
        self.db.commit()

    # ---- händelser --------------------------------------------------------------
    def log_event(self, ts: datetime, device: str, action: str, value, reason: str = "") -> None:
        self.db.execute("INSERT INTO events VALUES (?,?,?,?,?)", (ts.isoformat(), device, action, str(value), reason))
        self.db.commit()

    # ---- frågor -----------------------------------------------------------------
    def daily(self, since: datetime) -> list[dict]:
        rows = self.db.execute(
            "SELECT substr(start,1,10) d, SUM(kwh), SUM(cost_sek), MAX(avg_kw) FROM energy WHERE start >= ? GROUP BY d ORDER BY d",
            (since.isoformat(),)).fetchall()
        return [{"day": d, "kwh": round(k or 0, 2), "cost_sek": round(c or 0, 2), "max_kw": round(m or 0, 2)} for d, k, c, m in rows]

    def quarters(self, since: datetime) -> list[dict]:
        rows = self.db.execute("SELECT start, kwh, sek_per_kwh, cost_sek FROM energy WHERE start >= ? ORDER BY start",
                               (since.isoformat(),)).fetchall()
        return [{"start": s, "kwh": k, "sek_per_kwh": p, "cost_sek": c} for s, k, p, c in rows]

    def events(self, limit: int = 50) -> list[dict]:
        rows = self.db.execute("SELECT ts, device, action, value, reason FROM events ORDER BY ts DESC LIMIT ?", (limit,)).fetchall()
        return [dict(zip(("ts", "device", "action", "value", "reason"), r)) for r in rows]

    def export_csv(self, table: str, start: str, end: str) -> str:
        cols = {"prices": ("start", "area, start, end, sek_per_kwh"),
                "power": ("minute", "minute, avg_w, max_w, l1_a, l2_a, l3_a, samples"),
                "energy": ("start", "start, kwh, avg_kw, sek_per_kwh, cost_sek"),
                "events": ("ts", "ts, device, action, value, reason")}
        if table not in cols:
            raise ValueError("okänd tabell")
        key, sel = cols[table]
        cur = self.db.execute(f"SELECT {sel} FROM {table} WHERE {key} >= ? AND {key} < ? ORDER BY {key}", (start, end))
        out = io.StringIO()
        w = csv.writer(out, delimiter=";")
        w.writerow([c.strip() for c in sel.split(",")])
        for row in cur:
            w.writerow([str(v).replace(".", ",") if isinstance(v, float) else v for v in row])
        return out.getvalue()
