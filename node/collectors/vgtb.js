"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const config = require("../config");
const { nowUtcIso, setStationProfiles, upsertReadings, upsertStations } = require("../db");
const { CATEGORIES, METRIC_UNITS } = require("../metrics");
const { dayBounds, fmtTs } = require("../util");
const vgtbApi = require("./vgtb-api");

async function readJson(file) {
  return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
}

async function records(spec, directory, fetchJson) {
  if (Boolean(spec.file) === Boolean(spec.url)) throw new Error("Mỗi nhóm VGTB cần một file hoặc một URL");
  let payload;
  if (spec.file) {
    payload = await readJson(path.resolve(directory, spec.file));
  } else {
    const url = new URL(spec.url);
    const headers = vgtbApi.requestHeaders(url, spec.bearer === true);
    let response;
    try {
      response = await fetchJson(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    } catch {
      throw new Error("Không kết nối được API VGTB");
    }
    if (response.status !== 200) throw new Error("API VGTB trả về HTTP " + response.status);
    try {
      payload = await response.json();
    } catch {
      throw new Error("API VGTB không trả về JSON. Kiểm tra quyền đọc và URL.");
    }
  }
  if (spec.records) {
    for (const key of spec.records.split(".")) payload = payload && Object.hasOwn(payload, key) ? payload[key] : null;
  }
  if (!Array.isArray(payload)) throw new Error("Không tìm thấy danh sách bản ghi VGTB tại đường dẫn đã cấu hình");
  return payload;
}

function observationTime(raw) {
  const parts = typeof raw === "string" && /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.0+)?)?(Z|[+-]\d{2}:\d{2})?$/.exec(raw);
  if (!parts) throw new Error("Thời điểm đo phải dùng ngày giờ ISO, độ chính xác đến giây");
  const [, date, hour, minute, second = "00", offset = "+07:00"] = parts;
  dayBounds(date, date);
  const epoch = Date.parse(date + "T" + hour + ":" + minute + ":" + second + offset) / 1000;
  if (!Number.isFinite(epoch) || Number(hour) > 23 || fmtTs(epoch).slice(0, 4) < "1970") {
    throw new Error("Thời điểm đo không hợp lệ");
  }
  return epoch;
}

function numeric(raw) {
  if (raw === null) return null;
  if (typeof raw === "string" && /^[+-]?\d+(?:[.,]\d+)?$/.test(raw.trim())) {
    raw = Number(raw.trim().replace(",", "."));
  }
  if (!Number.isFinite(raw)) throw new Error("Giá trị đo phải là số hữu hạn hoặc null");
  return raw;
}

async function collect(conn, { runId = null, fetchJson = fetch } = {}) {
  if (!config.VGTB_CONFIG) throw new Error("Đặt VGTB_USERNAME và VGTB_PASSWORD để đăng nhập VGTB, hoặc dùng VGTB_TOKEN hay tệp VGTB_CONFIG");
  if (config.VGTB_CONFIG === "api") {
    return vgtbApi.importSnapshot(conn, await vgtbApi.download(conn, observationTime, fetchJson), runId, observationTime);
  }
  const feeds = await readJson(config.VGTB_CONFIG);
  if (feeds?.format === vgtbApi.format) return vgtbApi.importSnapshot(conn, feeds, runId, observationTime);
  if (!feeds || typeof feeds !== "object" || !Object.keys(feeds).length ||
      Object.keys(feeds).some((category) => !Object.hasOwn(CATEGORIES, category))) {
    throw new Error("Cấu hình VGTB cần ít nhất một nhóm kttv, reservoir hoặc irrigation");
  }
  const stations = new Map();
  const profiles = new Map();
  const readings = new Map();
  const collected = nowUtcIso();
  for (const [category, spec] of Object.entries(feeds)) {
    const { fields, metrics } = spec;
    if (!fields?.id || !fields.name || !fields.time || !metrics || !Object.keys(metrics).length ||
        Object.keys(metrics).some((key) => !Object.hasOwn(METRIC_UNITS, key))) {
      throw new Error("Ánh xạ VGTB không hợp lệ (" + category + ")");
    }
    const items = await records(spec, path.dirname(config.VGTB_CONFIG), fetchJson);
    for (const [index, item] of items.entries()) {
      try {
        const id = item[fields.id];
        const name = item[fields.name];
        if ((typeof id !== "string" && !Number.isSafeInteger(id)) || !String(id).trim() || typeof name !== "string" || !name.trim()) {
          throw new Error("Thiếu mã hoặc tên trạm / hồ");
        }
        const code = String(id).trim();
        const station = category + "/" + code;
        const ts = observationTime(item[fields.time]);
        const city = fields.city ? item[fields.city] ?? null : null;
        if (city !== null && typeof city !== "string") throw new Error("Địa phương phải là chuỗi");
        stations.set(station, { source: "vgtb", station, city, uuid: code, updated_at: collected });
        profiles.set(station, [category, name.trim(), "vgtb", station]);
        if (!Object.values(metrics).some((column) => Object.hasOwn(item, column))) throw new Error("Thiếu cột chỉ tiêu đã cấu hình");
        for (const [metric, column] of Object.entries(metrics)) {
          if (!Object.hasOwn(item, column)) continue;
          const key = JSON.stringify([station, ts, metric]);
          const value = numeric(item[column]);
          if (readings.has(key) && readings.get(key).value !== value) throw new Error("Hai giá trị khác nhau cho cùng một phép đo");
          readings.set(key, { source: "vgtb", station, ts, metric, value, value_text: null });
        }
      } catch (err) {
        throw new Error("VGTB " + category + ", bản ghi " + (index + 1) + ": " + err.message);
      }
    }
  }
  conn.beginImmediate();
  try {
    upsertStations(conn, [...stations.values()], { commit: false });
    setStationProfiles(conn, profiles.values());
    const changed = upsertReadings(conn, [...readings.values()], runId, { commit: false });
    conn.commit();
    return changed;
  } catch (err) {
    conn.rollback();
    throw err;
  }
}

module.exports = { collect };
