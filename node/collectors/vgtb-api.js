"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { nowUtcIso, setStationProfiles, upsertReadings, upsertStations } = require("../db");
const { dateRange, todayLocal } = require("../util");
const api = require("../../app/vgtb-api.json");

const appDir = path.resolve(__dirname, "../../app");
const baseUrl = new URL(api.base);
const format = "vgtb-api-v1";

function requestHeaders(url, bearer = false) {
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new Error("URL VGTB cần dùng HTTPS và không chứa thông tin đăng nhập");
  }
  const headers = { Accept: "application/json" };
  const token = process.env.VGTB_TOKEN?.trim();
  if (bearer && !token) throw new Error("Thiếu VGTB_TOKEN cho nguồn đã cấu hình");
  if (token && (url.origin === baseUrl.origin || bearer)) {
    headers.Authorization = "Bearer " + token;
  }
  return headers;
}

async function login(fetchJson) {
  const url = new URL(api.login, baseUrl);
  if (url.origin !== baseUrl.origin || url.username || url.password) {
    throw new Error("Địa chỉ đăng nhập phải thuộc máy chủ VGTB");
  }
  const username = process.env.VGTB_USERNAME?.trim();
  const password = process.env.VGTB_PASSWORD;
  if (!username || !password) {
    throw new Error("VGTB yêu cầu xác thực (HTTP 401). Đặt VGTB_USERNAME và VGTB_PASSWORD hoặc VGTB_TOKEN.");
  }
  let response;
  try {
    response = await fetchJson(url, {
      method: "POST",
      headers: { Accept: "application/json" },
      body: new URLSearchParams({ grant_type: "password", username, password }),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error("Không kết nối được máy chủ đăng nhập VGTB");
  }
  if (response.status !== 200) throw new Error("Đăng nhập VGTB trả về HTTP " + response.status);
  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Phản hồi đăng nhập VGTB không phải JSON");
  }
  const token = payload?.access_token;
  const type = payload?.token_type === undefined ? "bearer" : payload.token_type;
  if (typeof token !== "string" || !token || /[^!-~]/.test(token) || String(type).toLowerCase() !== "bearer") {
    throw new Error("Phản hồi đăng nhập VGTB thiếu Bearer token hợp lệ");
  }
  return token;
}

async function download(conn, timestamp, fetchJson = fetch, day = todayLocal()) {
  let headers = requestHeaders(baseUrl);
  async function read(route, params = {}) {
    const url = new URL(route, baseUrl);
    url.search = new URLSearchParams(params).toString();
    const get = () => fetchJson(url, { headers, redirect: "manual", signal: AbortSignal.timeout(30_000) });
    let res = await get();
    if (res.status === 401 && !headers.Authorization) {
      await res.body?.cancel();
      headers = { ...headers, Authorization: "Bearer " + await login(fetchJson) };
      res = await get();
    }
    if (res.status !== 200) throw new Error("VGTB " + route + " trả về HTTP " + res.status);
    return res.json();
  }
  const kttv = await read(api.kttv, { from_date: day, to_date: day, frequency: "1h" });
  const data = { format, day, kttv };
  const latest = conn.prepare(`SELECT MAX(ts) AS last FROM readings WHERE station_id=(
    SELECT id FROM stations WHERE source='vgtb' AND station=?)`);
  for (const [category, route] of Object.entries(api.collections)) {
    const catalog = await read(route);
    const matrix = await read(route + "/observations/matrix");
    const history = [];
    for (const lake of matrix) {
      if (lake.recorded_date !== day) continue;
      const { last } = latest.get(category + "/" + lake.lake_code);
      if (last !== null && timestamp(lake.recorded_at) - last <= 3600) continue;
      const detail = await read(route + "/" + encodeURIComponent(lake.reservoir_id) + "/observations", { date: day });
      if (!Array.isArray(detail.items) || detail.items.length !== detail.total) throw new Error("Chuỗi quan trắc hồ chưa đầy đủ");
      history.push(...detail.items);
    }
    data[category] = { catalog, matrix, history };
  }
  data.captured_at = nowUtcIso();
  return data;
}

function importSnapshot(conn, data, runId, timestamp, { live = false } = {}) {
  if (!data.day) throw new Error("Thiếu ngày truy vấn ma trận KTTV");
  dateRange(data.day, data.day);
  const cutoff = timestamp(data.captured_at);
  if (!Array.isArray(data.kttv?.rows) || !Array.isArray(data.kttv.time_headers)) throw new Error("Sai cấu trúc ma trận KTTV");
  for (const category of Object.keys(api.collections)) {
    const feed = data[category];
    if (!Array.isArray(feed?.catalog?.items) || feed.catalog.items.length !== feed.catalog.total ||
        !Array.isArray(feed.matrix) || !Array.isArray(feed.history ?? [])) {
      throw new Error("Danh mục hoặc ma trận VGTB chưa đầy đủ (" + category + ")");
    }
  }
  const payload = JSON.stringify(data);
  const sitesSql = fs.readFileSync(path.join(appDir, "vgtb_sites.sql"), "utf8");
  const samplesSql = fs.readFileSync(path.join(appDir, "vgtb_samples.sql"), "utf8");
  const stations = new Map();
  const profiles = [];
  const siteKeys = new Map();
  for (const s of conn.all(sitesSql, payload)) {
    if ([s.code, s.remote_id, s.name].some((key) => key == null || !String(key).trim())) {
      throw new Error("Danh mục VGTB thiếu mã hoặc tên trạm / hồ");
    }
    const station = s.category + "/" + s.code;
    const remote = s.category + "/" + s.remote_id;
    if (stations.has(station) || siteKeys.has(remote)) throw new Error("Danh mục VGTB trùng mã trạm / hồ trong cùng nhóm");
    siteKeys.set(remote, station);
    stations.set(station, { source: "vgtb", station, uuid: String(s.code), city: s.city, extra: s.extra, updated_at: data.captured_at });
    profiles.push([s.category, s.name, "vgtb", station]);
  }
  const readings = new Map();
  for (const r of conn.all(samplesSql, payload, JSON.stringify(api.metrics))) {
    const ts = timestamp(r.ts);
    if (ts > cutoff) continue;
    const station = siteKeys.get(r.category + "/" + r.remote_id);
    if (!station || !["integer", "real", "null"].includes(r.kind) || (r.value !== null && !Number.isFinite(r.value))) {
      throw new Error("Giá trị hoặc mã trạm / hồ VGTB không hợp lệ (" + r.category + ")");
    }
    const key = JSON.stringify([station, ts, r.metric]);
    readings.set(key, { source: "vgtb", station, ts, metric: r.metric, value: r.value, value_text: r.note });
  }
  return saveObservations(conn, stations, profiles, readings, runId, { live });
}

function saveObservations(conn, stations, profiles, readings, runId, { live }) {
  const rows = [...readings.values()];
  if (live && !rows.some((row) => Number.isFinite(row.value))) {
    throw new Error("Nguồn VGTB không trả về số đo hợp lệ");
  }
  conn.beginImmediate();
  try {
    upsertStations(conn, [...stations.values()], { commit: false });
    setStationProfiles(conn, profiles);
    const changed = upsertReadings(conn, rows, runId, { commit: false });
    conn.commit();
    return changed;
  } catch (err) {
    conn.rollback();
    throw err;
  }
}

module.exports = { format, requestHeaders, download, importSnapshot, saveObservations };
