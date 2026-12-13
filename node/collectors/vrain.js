"use strict";

const config = require("../config");
const { nowUtcIso, upsertReadings, upsertStations } = require("../db");
const { nowLocalParts } = require("../util");

const SOURCE = "vrain";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round3(value) {
  const rounded = Number(value.toFixed(3));
  return rounded === 0 ? 0 : rounded;
}

function round5(value) {
  const rounded = Number(value.toFixed(5));
  return rounded === 0 ? 0 : rounded;
}

async function defaultFetchJson(url, { timeout = 45_000, attempts = 3, sleepFn = sleep } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeout),
        headers: {
          "User-Agent": config.HTTP_UA,
          Referer: config.VRAIN_REFERER,
          Accept: "application/json",
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.json();
    } catch (err) {
      last = err;
      if (i + 1 < attempts) {
        await sleepFn(2000 * (i + 1));
      }
    }
  }
  throw new Error(`GET ${url} thất bại: ${last?.message || last}`);
}

async function refreshMeta(conn, { fetchJson = defaultFetchJson } = {}) {
  const summary = await fetchJson(config.VRAIN_SUMMARY_URL);
  const meta = new Map();
  let failed = 0;

  for (const item of summary || []) {
    const cid = item?.cityId;
    if (!cid) continue;
    let stations;
    try {
      stations = await fetchJson(config.VRAIN_CITY_URL.replace("{city_id}", encodeURIComponent(cid)), {
        timeout: 30_000,
      });
    } catch {
      failed += 1;
      continue;
    }
    for (const s of stations || []) {
      const st = s?.station || {};
      const lat = round5(Number(st.lat || 0));
      const lng = round5(Number(st.lng || 0));
      const key = JSON.stringify([st.name || null, lat, lng]);
      meta.set(key, {
        name: st.name,
        lat,
        lng,
        city: st.city?.name ?? null,
        address: st.address ?? null,
        uuid: st.uuid ?? null,
      });
    }
  }

  const rows = [];
  const ts = nowUtcIso();
  for (const m of meta.values()) {
    if (!m.name) continue;
    rows.push({
      source: SOURCE,
      station: m.name,
      lat: m.lat,
      lng: m.lng,
      city: m.city,
      address: m.address,
      uuid: m.uuid,
      extra: null,
      updated_at: ts,
    });
  }
  upsertStations(conn, rows);
  if (failed > 0) {
    throw new Error(`Chưa tải được thông tin ${failed} tỉnh; sẽ thử lại lần thu thập tiếp theo`);
  }
  return rows.length;
}

function hourlyRain(current, previous, now = new Date()) {
  const ts = nowLocalParts(now).hourStr;
  const collected = nowUtcIso();
  const entries = current instanceof Map ? [...current.entries()] : Object.entries(current || {});
  const getPrev = (name) =>
    previous instanceof Map
      ? previous.get(name)
      : Object.prototype.hasOwnProperty.call(previous || {}, name)
        ? previous[name]
        : undefined;

  const result = [];
  for (const [name, counter] of entries) {
    const before = getPrev(name);
    let value;
    let text;
    if (before === null || before === undefined) {
      value = null;
      text = "Không đủ số liệu trước đó";
    } else if (counter < before) {
      value = null;
      text = "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới";
    } else {
      value = round3(counter - before);
      text = value === 0 ? "Không mưa" : "Mưa";
    }
    result.push({
      source: SOURCE,
      station: name,
      ts,
      metric: "rain_mm",
      value,
      value_text: text,
      unit: "mm",
      collected_at: collected,
    });
  }
  return result;
}

function intervalMeasurement(current, baseline, hourGap) {
  if (baseline === null || baseline === undefined) {
    return [null, "Thiết lập mốc — bỏ qua khoảng trước", true];
  }
  if (current < baseline) {
    return [null, "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới", true];
  }
  if (hourGap > 1) {
    return [null, "Bỏ qua giờ bị thiếu — đã lập mốc mới", true];
  }
  const amount = round3(current - baseline);
  return [amount, amount === 0 ? "Không mưa" : "Mưa", hourGap === 1];
}

async function refreshMetadataIfDue(conn, observedAt, { refreshMetaFn, provinceFilter }) {
  const last = conn.get("SELECT value FROM collector_state WHERE key='vrain_metadata_at'");
  if (last && observedAt - Number(last.value) < 20 * 3600) {
    return;
  }
  try {
    const count = await refreshMetaFn(conn);
    if (count) {
      conn.run(
        "INSERT INTO collector_state(key,value) VALUES('vrain_metadata_at',?) " +
          "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        String(observedAt)
      );
    }
  } catch (err) {
    console.warn("Không cập nhật được thông tin tỉnh/trạm Vrain:", err?.message || err);
    if (
      provinceFilter.length > 0 &&
      !conn.get("SELECT 1 FROM stations WHERE source=? AND city IS NOT NULL LIMIT 1", SOURCE)
    ) {
      throw new Error("Chưa có thông tin tỉnh để áp dụng bộ lọc Vrain");
    }
  }
}

function parseCounter(raw) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === "boolean" ||
    typeof raw === "object" ||
    (typeof raw === "string" && raw.trim() === "")
  ) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return null;
  }
  return value;
}

async function collect(conn, opts = {}) {
  const {
    now = new Date(),
    runId = null,
    fetchJson = defaultFetchJson,
    refreshMetaFn = (c) => refreshMeta(c, { fetchJson }),
    provinceFilter = config.VRAIN_PROVINCE_FILTER,
    upsertReadingsFn = upsertReadings,
  } = opts;

  const parts = nowLocalParts(now);
  const ts = parts.hourStr;
  const hourEpoch = parts.hourEpoch;
  const observedAt = parts.epoch;

  const payload = await fetchJson(config.VRAIN_ALL_URL);
  if (!Array.isArray(payload)) {
    throw new Error("all.json trả về định dạng lạ");
  }

  await refreshMetadataIfDue(conn, observedAt, { refreshMetaFn, provinceFilter });

  const cityOf = new Map(
    conn.all("SELECT station, city FROM stations WHERE source=?", SOURCE).map((r) => [r.station, r.city || ""])
  );

  const current = new Map();
  const stations = [];
  const updatedAt = nowUtcIso();
  for (const item of payload) {
    const name = String(item?.sn || "").trim();
    if (!name || current.has(name)) continue;
    if (
      provinceFilter.length > 0 &&
      !provinceFilter.some((k) => (cityOf.get(name) || "").toLowerCase().includes(k.toLowerCase()))
    ) {
      continue;
    }
    const counter = parseCounter(item?.d);
    if (counter === null) continue;
    current.set(name, counter);
    stations.push({
      source: SOURCE,
      station: name,
      lat: item.lt ?? null,
      lng: item.lg ?? null,
      city: null,
      address: null,
      uuid: null,
      extra: null,
      updated_at: updatedAt,
    });
  }

  if (current.size === 0) {
    throw new Error("Không có số đo Vrain hợp lệ phù hợp bộ lọc tỉnh");
  }

  conn.beginImmediate();
  try {
    upsertStations(conn, stations, { commit: false });
    const saved = new Map(
      conn
        .all(
          `SELECT s.id, s.station, c.counter, c.observed_at,
                  i.hour_epoch, i.opening_counter, i.invalid_reason,
                  h.hour_epoch AS legacy_hour, h.counter AS legacy_counter
           FROM stations s
           LEFT JOIN vrain_counters c ON c.station_id=s.id
           LEFT JOIN vrain_interval_state i ON i.station_id=s.id
           LEFT JOIN vrain_hour_baselines h ON h.station_id=s.id
           WHERE s.source=?`,
          SOURCE
        )
        .map((r) => [r.station, r])
    );

    const rows = [];
    const upsertIntervalStmt = conn.prepare(
      `INSERT INTO vrain_interval_state VALUES(?,?,?,?)
       ON CONFLICT(station_id) DO UPDATE SET
         hour_epoch=excluded.hour_epoch,
         opening_counter=excluded.opening_counter,
         invalid_reason=excluded.invalid_reason`
    );
    const upsertCounterStmt = conn.prepare(
      `INSERT INTO vrain_counters VALUES(?,?,?)
       ON CONFLICT(station_id) DO UPDATE SET
         counter=excluded.counter,
         observed_at=excluded.observed_at`
    );
    const oldRainStmt = conn.prepare(
      "SELECT value FROM readings WHERE station_id=? AND ts=? AND metric='rain_mm'"
    );
    const rawPrevStmt = conn.prepare(
      "SELECT value FROM readings WHERE station_id=? AND ts=? AND metric='rain_counter_mm'"
    );

    for (const [name, counter] of current.entries()) {
      const previous = saved.get(name);
      if (previous.observed_at !== null && observedAt < previous.observed_at) {
        continue;
      }
      let opening = null;
      let reason = "Thiết lập mốc — bỏ qua khoảng trước";

      if (previous.counter !== null) {
        const previousHour = Math.floor(previous.observed_at / 3600) * 3600;
        const gap = Math.floor((hourEpoch - previousHour) / 3600);
        if (previous.hour_epoch === hourEpoch) {
          opening = previous.opening_counter;
          reason = previous.invalid_reason;
        } else if (gap === 1) {
          opening = previous.counter;
          reason = null;
        } else if (gap > 1) {
          reason = "Bỏ qua giờ bị thiếu — đã lập mốc mới";
        } else if (gap === 0 && previous.hour_epoch === null) {
          const old = oldRainStmt.get(previous.id, hourEpoch);
          const raw = rawPrevStmt.get(previous.id, hourEpoch - 3600);
          if (old && old.value !== null && raw && raw.value !== null) {
            const reset =
              previous.legacy_hour === hourEpoch && previous.legacy_counter < raw.value;
            if (previous.counter >= raw.value && !reset) {
              opening = raw.value;
              reason = null;
            }
          }
        }
        if (counter < previous.counter) {
          opening = null;
          reason = "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới";
        }
      }

      const amount = opening !== null ? round3(counter - opening) : null;
      const note = amount === null ? reason : amount === 0 ? "Không mưa" : "Mưa";

      rows.push({
        source: SOURCE,
        station: name,
        ts,
        metric: "rain_mm",
        value: amount,
        value_text: note,
      });
      rows.push({
        source: SOURCE,
        station: name,
        ts,
        metric: "rain_counter_mm",
        value: counter,
        value_text: "Số đo cộng dồn tại mốc giờ — không phải lượng mưa trong giờ",
      });

      upsertIntervalStmt.run(previous.id, hourEpoch, opening, reason);
      upsertCounterStmt.run(previous.id, counter, observedAt);
    }

    const changed = upsertReadingsFn(conn, rows, runId, { commit: false });
    conn.commit();
    return changed;
  } catch (err) {
    conn.rollback();
    throw err;
  }
}

module.exports = {
  SOURCE,
  defaultFetchJson,
  refreshMeta,
  hourlyRain,
  intervalMeasurement,
  collect,
};
