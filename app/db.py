"""Lớp truy cập SQLite: schema chuẩn hoá, upsert, ghi log lần thu thập.

Thiết kế để chạy dài hạn: readings chỉ giữ station_id (int) + ts epoch (int) + metric,
đơn vị suy ra từ bảng metrics -> ~100 B/dòng thay vì ~340 B/dòng.
"""
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from .config import DB_PATH
from .util import to_epoch
from .display import _sort_key

SCHEMA = """
CREATE TABLE IF NOT EXISTS stations (
    id          INTEGER PRIMARY KEY,
    source      TEXT NOT NULL,
    station     TEXT NOT NULL,
    lat         REAL,
    lng         REAL,
    city        TEXT,
    address     TEXT,
    uuid        TEXT,
    extra       TEXT,
    updated_at  TEXT,
    UNIQUE (source, station)
);

CREATE TABLE IF NOT EXISTS readings (
    id          INTEGER PRIMARY KEY,
    station_id  INTEGER NOT NULL REFERENCES stations (id),
    ts          INTEGER NOT NULL,       -- epoch giây (UTC)
    metric      TEXT NOT NULL,          -- rain_mm | rain_counter_mm | water_level_m ...
    value       REAL,
    value_text  TEXT,                   -- trạng thái / ghi chú dạng chữ
    run_id      INTEGER,                -- lần thu thập đã ghi dòng này
    UNIQUE (station_id, ts, metric)
);

-- Counter gần nhất của Vrain; giữ độc lập để chống nhầm với mưa theo giờ.
CREATE TABLE IF NOT EXISTS vrain_counters (
    station_id INTEGER PRIMARY KEY REFERENCES stations(id),
    counter REAL NOT NULL,
    observed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS vrain_hour_baselines (
    station_id INTEGER PRIMARY KEY REFERENCES stations(id),
    hour_epoch INTEGER NOT NULL,
    counter REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS vrain_interval_state (
    station_id INTEGER PRIMARY KEY REFERENCES stations(id),
    hour_epoch INTEGER NOT NULL,
    opening_counter REAL,
    invalid_reason TEXT
);
CREATE TABLE IF NOT EXISTS collector_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_readings_ts ON readings (ts);
CREATE INDEX IF NOT EXISTS ix_readings_station_metric_ts ON readings (station_id, metric, ts);
CREATE INDEX IF NOT EXISTS ix_stations_source_city ON stations (source, city);

CREATE TABLE IF NOT EXISTS runs (
    id          INTEGER PRIMARY KEY,
    source      TEXT NOT NULL,
    started_at  TEXT,
    finished_at TEXT,
    status      TEXT,                   -- ok | error
    rows        INTEGER,
    message     TEXT
);
CREATE INDEX IF NOT EXISTS ix_runs_source_id ON runs (source, id);
"""


def connect(*, check_same_thread=True):
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=60, check_same_thread=check_same_thread)
    conn.row_factory = sqlite3.Row
    conn.create_collation("VI", lambda a, b: (_sort_key(a) > _sort_key(b)) - (_sort_key(a) < _sort_key(b)))
    conn.create_function("vi_sort", 1, _sort_key, deterministic=True)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=60000")
    return conn


def init_db(force_reset=False):
    with closing(connect()) as conn:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(readings)")}
        if cols and "station_id" not in cols and not force_reset:
            raise RuntimeError("DB dùng schema cũ; cần sao lưu và chuyển đổi trước khi khởi động")
        if force_reset:
            conn.executescript(
                "DROP VIEW IF EXISTS vgtb_catalog; DROP VIEW IF EXISTS monitoring_stations; DROP TABLE IF EXISTS station_profiles;"
                "DROP TABLE IF EXISTS readings; DROP TABLE IF EXISTS stations; DROP TABLE IF EXISTS runs;"
                "DROP TABLE IF EXISTS vrain_counters; DROP TABLE IF EXISTS vrain_hour_baselines;"
                "DROP TABLE IF EXISTS vrain_interval_state; DROP TABLE IF EXISTS collector_state;"
            )
        conn.executescript(SCHEMA)
        conn.executescript(Path(__file__).with_name("monitoring.sql").read_text(encoding="utf-8"))
        conn.commit()


READING_SQL = """
INSERT INTO readings (station_id, ts, metric, value, value_text, run_id)
VALUES (:station_id, :ts, :metric, :value, :value_text, :run_id)
ON CONFLICT (station_id, ts, metric) DO UPDATE SET
    value      = excluded.value,
    value_text = excluded.value_text,
    run_id     = excluded.run_id
WHERE readings.value IS NOT excluded.value
   OR readings.value_text IS NOT excluded.value_text
"""

STATION_SQL = """
INSERT INTO stations (source, station, lat, lng, city, address, uuid, extra, updated_at)
VALUES (:source, :station, :lat, :lng, :city, :address, :uuid, :extra, :updated_at)
ON CONFLICT (source, station) DO UPDATE SET
    lat = COALESCE(excluded.lat, stations.lat),
    lng = COALESCE(excluded.lng, stations.lng),
    city = COALESCE(excluded.city, stations.city),
    address = COALESCE(excluded.address, stations.address),
    uuid = COALESCE(excluded.uuid, stations.uuid),
    extra = COALESCE(excluded.extra, stations.extra),
    updated_at = excluded.updated_at
"""


def _station_ids(conn, pairs):
    """[(source, station), ...] -> {(source, station): id} (chỉ cái đã tồn tại)."""
    out = {}
    pairs = list(pairs)
    for i in range(0, len(pairs), 400):
        chunk = pairs[i : i + 400]
        names = list({n for (_s, n) in chunk})
        ph = ",".join("?" * len(names))
        for r in conn.execute(
            f"SELECT id, source, station FROM stations WHERE station IN ({ph})", names
        ):
            out[(r["source"], r["station"])] = r["id"]
    return out


def upsert_readings(conn, rows, run_id=None, *, commit=True):
    """rows: dict(source, station, ts 'YYYY-MM-DD HH:MM', metric, value, value_text).
    Trả về số dòng thực sự thêm mới hoặc thay đổi."""
    if not rows:
        return 0
    pairs = {(r["source"], r["station"]) for r in rows}
    ids = _station_ids(conn, pairs)
    missing = [
        {
            "source": s,
            "station": n,
            "lat": None,
            "lng": None,
            "city": None,
            "address": None,
            "uuid": None,
            "extra": None,
            "updated_at": now_utc_iso(),
        }
        for (s, n) in pairs
        if (s, n) not in ids
    ]
    if missing:
        conn.executemany(STATION_SQL, missing)
        if commit:
            conn.commit()
        ids.update(_station_ids(conn, [(m["source"], m["station"]) for m in missing]))

    payload = []
    for r in rows:
        sid = ids.get((r["source"], r["station"]))
        if sid is None:
            continue
        payload.append(
            {
                "station_id": sid,
                "ts": r["ts"] if isinstance(r["ts"], int) else to_epoch(r["ts"]),
                "metric": r["metric"],
                "value": r["value"],
                "value_text": r["value_text"],
                "run_id": run_id,
            }
        )
    before = conn.total_changes
    conn.executemany(READING_SQL, payload)
    if commit:
        conn.commit()
    return conn.total_changes - before


def upsert_stations(conn, rows, *, commit=True):
    if not rows:
        return 0
    before = conn.total_changes
    conn.executemany(STATION_SQL, rows)
    if commit:
        conn.commit()
    return conn.total_changes - before


def set_station_profiles(conn, profiles):
    conn.executemany(
        """INSERT INTO station_profiles(station_id, category, display_name)
           SELECT id, ?, ? FROM stations WHERE source=? AND station=?
           ON CONFLICT(station_id) DO UPDATE SET
               category=excluded.category, display_name=excluded.display_name""", profiles)


def now_utc_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def log_run(conn, source, status, rows, message, started_at, finished_at):
    cur = conn.execute(
        "INSERT INTO runs (source, started_at, finished_at, status, rows, message) VALUES (?,?,?,?,?,?)",
        (source, started_at, finished_at, status, rows, (message or "")[:2000]),
    )
    conn.commit()
    return cur.lastrowid


def prune(conn, days):
    if days <= 0:
        return 0
    cutoff = int(datetime.now(timezone.utc).timestamp()) - days * 86400
    cur = conn.execute("DELETE FROM readings WHERE ts < ?", (cutoff,))
    conn.commit()
    return cur.rowcount
