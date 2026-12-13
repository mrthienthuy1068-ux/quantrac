"use strict";
const fs = require("node:fs");
const path = require("node:path");

const config = require("./config");
const { sortKey } = require("./display");
const { toEpoch } = require("./util");

const SCHEMA = `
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
    ts          INTEGER NOT NULL,
    metric      TEXT NOT NULL,
    value       REAL,
    value_text  TEXT,
    run_id      INTEGER,
    UNIQUE (station_id, ts, metric)
);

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
    status      TEXT,
    rows        INTEGER,
    message     TEXT
);
CREATE INDEX IF NOT EXISTS ix_runs_source_id ON runs (source, id);
`;

let driverCache = null;

function getDriver() {
  if (driverCache) return driverCache;
  try {
    const { DatabaseSync } = require("node:sqlite");
    driverCache = { kind: "node:sqlite", DatabaseSync };
    return driverCache;
  } catch {
    const BetterSqlite3 = require("better-sqlite3");
    driverCache = { kind: "better-sqlite3", BetterSqlite3 };
    return driverCache;
  }
}

function sanitizeValue(value) {
  return value === undefined ? null : value;
}

function sanitizeArgs(args) {
  if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && !Buffer.isBuffer(args[0])) {
    const out = {};
    for (const [key, val] of Object.entries(args[0])) {
      out[key] = sanitizeValue(val);
    }
    return [out];
  }
  return args.map(sanitizeValue);
}

function normalizeRow(row) {
  return row ? { ...row } : null;
}

function wrapDb(raw, kind) {
  let txDepth = 0;

  const conn = {
    driver: kind,
    get inTransaction() {
      return kind === "node:sqlite" ? Boolean(raw.isTransaction) : Boolean(raw.inTransaction) || txDepth > 0;
    },
    exec(sql) {
      raw.exec(sql);
    },
    prepare(sql) {
      const stmt = raw.prepare(sql);
      return {
        get(...args) {
          return normalizeRow(stmt.get(...sanitizeArgs(args)));
        },
        all(...args) {
          return stmt.all(...sanitizeArgs(args)).map((row) => ({ ...row }));
        },
        run(...args) {
          const info = stmt.run(...sanitizeArgs(args));
          return {
            changes: Number(info.changes || 0),
            lastInsertRowid: Number(info.lastInsertRowid || 0),
          };
        },
      };
    },
    get(sql, ...args) {
      return conn.prepare(sql).get(...args);
    },
    all(sql, ...args) {
      return conn.prepare(sql).all(...args);
    },
    run(sql, ...args) {
      return conn.prepare(sql).run(...args);
    },
    begin() {
      raw.exec("BEGIN");
      txDepth += 1;
    },
    beginImmediate() {
      raw.exec("BEGIN IMMEDIATE");
      txDepth += 1;
    },
    commit() {
      if (conn.inTransaction) {
        raw.exec("COMMIT");
      }
      txDepth = 0;
    },
    rollback() {
      if (conn.inTransaction) {
        raw.exec("ROLLBACK");
      }
      txDepth = 0;
    },
    totalChanges() {
      return Number(raw.prepare("SELECT total_changes() AS n").get().n);
    },
    close() {
      raw.close();
    },
  };

  return conn;
}

function connect(dbPath = config.DB_PATH) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const driver = getDriver();
  const raw =
    driver.kind === "node:sqlite"
      ? new driver.DatabaseSync(dbPath)
      : new driver.BetterSqlite3(dbPath, { timeout: 60000 });
  raw.function("vi_sort", { deterministic: true }, (text) => sortKey(text));
  raw.exec("PRAGMA busy_timeout=60000");
  raw.exec("PRAGMA journal_mode=WAL");
  raw.exec("PRAGMA synchronous=NORMAL");
  return wrapDb(raw, driver.kind);
}

function initDb({ forceReset = false, dbPath = config.DB_PATH } = {}) {
  config.ensureDataDirs();
  const conn = connect(dbPath);
  try {
    const cols = new Set(conn.all("PRAGMA table_info(readings)").map((r) => r.name));
    if (cols.size > 0 && !cols.has("station_id") && !forceReset) {
      throw new Error("DB dùng schema cũ; cần sao lưu và chuyển đổi trước khi khởi động");
    }
    if (forceReset) {
      conn.exec(
        "DROP VIEW IF EXISTS vgtb_catalog; DROP VIEW IF EXISTS monitoring_stations; DROP TABLE IF EXISTS station_profiles;" +
        "DROP TABLE IF EXISTS readings; DROP TABLE IF EXISTS stations; DROP TABLE IF EXISTS runs;" +
          "DROP TABLE IF EXISTS vrain_counters; DROP TABLE IF EXISTS vrain_hour_baselines;" +
          "DROP TABLE IF EXISTS vrain_interval_state; DROP TABLE IF EXISTS collector_state;"
      );
    }
    conn.exec(SCHEMA);
    conn.exec(fs.readFileSync(path.join(__dirname, "../app/monitoring.sql"), "utf8"));
  } finally {
    conn.close();
  }
}

const READING_SQL = `
INSERT INTO readings (station_id, ts, metric, value, value_text, run_id)
VALUES (?, ?, ?, ?, ?, ?)
ON CONFLICT (station_id, ts, metric) DO UPDATE SET
    value      = excluded.value,
    value_text = excluded.value_text,
    run_id     = excluded.run_id
WHERE readings.value IS NOT excluded.value
   OR readings.value_text IS NOT excluded.value_text
`;

const STATION_SQL = `
INSERT INTO stations (source, station, lat, lng, city, address, uuid, extra, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT (source, station) DO UPDATE SET
    lat = COALESCE(excluded.lat, stations.lat),
    lng = COALESCE(excluded.lng, stations.lng),
    city = COALESCE(excluded.city, stations.city),
    address = COALESCE(excluded.address, stations.address),
    uuid = COALESCE(excluded.uuid, stations.uuid),
    extra = COALESCE(excluded.extra, stations.extra),
    updated_at = excluded.updated_at
`;

function stationIds(conn, pairs) {
  const out = new Map();
  const list = [...pairs];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    const names = [...new Set(chunk.map(([, station]) => station))];
    if (!names.length) continue;
    const placeholders = names.map(() => "?").join(",");
    for (const r of conn.all(
      `SELECT id, source, station FROM stations WHERE station IN (${placeholders})`,
      ...names
    )) {
      out.set(`${r.source}\0${r.station}`, r.id);
    }
  }
  return out;
}

function nowUtcIso(date = new Date()) {
  return date.toISOString().replace(/\.\d{3}Z$/, "+00:00");
}

function upsertStations(conn, rows, { commit = true } = {}) {
  if (!rows || rows.length === 0) return 0;
  const startedTx = commit && !conn.inTransaction;
  if (startedTx) conn.beginImmediate();
  try {
    const before = conn.totalChanges();
    const stmt = conn.prepare(STATION_SQL);
    for (const r of rows) {
      stmt.run(
        r.source,
        r.station,
        r.lat ?? null,
        r.lng ?? null,
        r.city ?? null,
        r.address ?? null,
        r.uuid ?? null,
        r.extra ?? null,
        r.updated_at ?? null
      );
    }
    const changed = conn.totalChanges() - before;
    if (startedTx) conn.commit();
    return changed;
  } catch (err) {
    if (startedTx) conn.rollback();
    throw err;
  }
}

function setStationProfiles(conn, profiles) {
  const stmt = conn.prepare(
    `INSERT INTO station_profiles(station_id, category, display_name)
     SELECT id, ?, ? FROM stations WHERE source=? AND station=?
     ON CONFLICT(station_id) DO UPDATE SET category=excluded.category, display_name=excluded.display_name`
  );
  for (const profile of profiles) stmt.run(...profile);
}

function upsertReadings(conn, rows, runId = null, { commit = true } = {}) {
  if (!rows || rows.length === 0) return 0;
  const pairMap = new Map();
  for (const r of rows) {
    const key = `${r.source}\0${r.station}`;
    if (!pairMap.has(key)) pairMap.set(key, [r.source, r.station]);
  }
  const pairs = [...pairMap.values()];
  const ids = stationIds(conn, pairs);
  const nowIso = nowUtcIso();
  const missing = pairs
    .filter(([source, station]) => !ids.has(`${source}\0${station}`))
    .map(([source, station]) => ({
      source,
      station,
      lat: null,
      lng: null,
      city: null,
      address: null,
      uuid: null,
      extra: null,
      updated_at: nowIso,
    }));

  const startedTx = commit && !conn.inTransaction;
  if (startedTx) conn.beginImmediate();
  try {
    if (missing.length > 0) {
      upsertStations(conn, missing, { commit: false });
      const fetched = stationIds(
        conn,
        missing.map((m) => [m.source, m.station])
      );
      for (const [k, v] of fetched.entries()) ids.set(k, v);
    }

    const before = conn.totalChanges();
    const stmt = conn.prepare(READING_SQL);
    for (const r of rows) {
      const sid = ids.get(`${r.source}\0${r.station}`);
      if (sid === undefined) continue;
      const tsEpoch = typeof r.ts === "number" ? r.ts : toEpoch(r.ts);
      stmt.run(
        sid,
        tsEpoch,
        r.metric,
        r.value ?? null,
        r.value_text ?? null,
        runId ?? null
      );
    }
    const changed = conn.totalChanges() - before;
    if (startedTx) conn.commit();
    return changed;
  } catch (err) {
    if (startedTx) conn.rollback();
    throw err;
  }
}

function logRun(conn, source, status, rows, message, startedAt, finishedAt) {
  const info = conn.run(
    "INSERT INTO runs (source, started_at, finished_at, status, rows, message) VALUES (?,?,?,?,?,?)",
    source,
    startedAt ?? null,
    finishedAt ?? null,
    status ?? null,
    rows ?? 0,
    String(message || "").slice(0, 2000)
  );
  return info.lastInsertRowid;
}

function prune(conn, days, now = new Date()) {
  if (!days || days <= 0) return 0;
  const cutoff = Math.floor(now.getTime() / 1000) - days * 86400;
  const info = conn.run("DELETE FROM readings WHERE ts < ?", cutoff);
  return info.changes;
}

module.exports = {
  SCHEMA,
  connect,
  initDb,
  upsertStations,
  setStationProfiles,
  upsertReadings,
  nowUtcIso,
  logRun,
  prune,
};
