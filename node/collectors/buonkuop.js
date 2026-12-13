"use strict";

const config = require("../config");
const { nowUtcIso, setStationProfiles, upsertReadings, upsertStations } = require("../db");
const { VN_OFFSET_MS, nowLocalParts } = require("../util");

const SOURCE = "buonkuop";

const COLUMNS = {
  MNH: ["water_level_m", "Mực nước hồ", "m"],
  LLV: ["inflow_m3s", "Lưu lượng về", "m³/s"],
  LLCM: ["turbine_flow_m3s", "Lưu lượng chạy máy", "m³/s"],
  LLXT: ["spill_flow_m3s", "Lưu lượng xả tràn", "m³/s"],
  LLMT: ["llmt_m3s", "LLMT", "m³/s"],
  LLGS: ["llgs_m3s", "LLGS", "m³/s"],
  "Mực nước (m)": ["water_level_m", "Mực nước", "m"],
};

const DATE_RE = /(\d{1,2})\s*\/\s*(\d{1,2})\D{0,24}?(\d{1,2})\s*:\s*(\d{2})/;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad4(n) {
  return String(n).padStart(4, "0");
}

async function defaultFetchText(url, { timeout = 60_000, attempts = 3, sleepFn = sleep } = {}) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeout),
        headers: {
          "User-Agent": config.HTTP_UA,
          "Accept-Language": "vi,en",
        },
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.text();
    } catch (err) {
      last = err;
      if (i + 1 < attempts) {
        await sleepFn(2000 * (i + 1));
      }
    }
  }
  throw new Error(`GET ${url} thất bại: ${last?.message || last}`);
}

function cleanHtml(fragment) {
  let text = String(fragment || "");
  text = text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ");
  text = text.replace(/<br\s*\/?>/gi, " ");
  text = text.replace(/<[^>]+>/g, " ");
  text = text.replace(/&nbsp;/g, " ").replace(/&sum;/g, "Σ").replace(/&amp;/g, "&");
  return text.replace(/\s+/g, " ").trim();
}

function parseNum(text) {
  if (text === null || text === undefined) return null;
  let t = String(text).trim().replace(/ /g, "");
  if (["", "-", "…", "...", "–"].includes(t)) return null;
  if (t.includes(",") && t.includes(".")) {
    t = t.replace(/\./g, "").replace(",", ".");
  } else if (t.includes(",")) {
    t = t.replace(",", ".");
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return null;
  const value = Number(t);
  return Number.isFinite(value) ? value : null;
}

function parseTs(text, now = new Date()) {
  const m = DATE_RE.exec(String(text || ""));
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const hour = Number(m[3]);
  const minute = Number(m[4]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }

  const nowMs = now.getTime();
  let year = nowLocalParts(now).year;
  for (let i = 0; i < 3; i++) {
    const probe = new Date(Date.UTC(year, month - 1, day, hour, minute, 0));
    probe.setUTCFullYear(year);
    if (
      probe.getUTCFullYear() !== year ||
      probe.getUTCMonth() !== month - 1 ||
      probe.getUTCDate() !== day
    ) {
      return null;
    }
    const dtMs = probe.getTime() - VN_OFFSET_MS;
    if (dtMs - nowMs > 200 * 86_400_000) {
      year -= 1;
      continue;
    }
    if (nowMs - dtMs > 400 * 86_400_000) {
      year += 1;
      continue;
    }
    return {
      ts: `${pad4(year)}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}`,
      date: new Date(dtMs),
    };
  }
  return null;
}

function pumpRows(html, now, collected) {
  const idx = html.indexOf("Ký hiệu");
  if (idx < 0) return [];
  const start = html.lastIndexOf("<table", idx);
  const end = html.indexOf("</table>", idx);
  if (start < 0 || end < 0) return [];
  const chunk = html.slice(start, end);
  const out = [];
  const currentHour = nowLocalParts(now).hourStr;
  for (const trMatch of chunk.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
    const cells = [...trMatch[0].matchAll(/<td[\s\S]*?<\/td>/gi)].map((c) => cleanHtml(c[0]));
    if (cells.length < 4) continue;
    const name = cells[1];
    if (!name || name.toLowerCase().startsWith("tên trạm")) continue;
    const value = parseNum(cells[2]);
    const note = cells[3] || null;
    out.push({
      source: SOURCE,
      station: name,
      ts: currentHour,
      metric: "water_level_m",
      value,
      value_text: note ? `Cao độ sân/đường: ${note}` : null,
      unit: "m",
      collected_at: collected,
    });
  }
  return out;
}

async function collect(conn, opts = {}) {
  const { now = new Date(), runId = null, fetchText = defaultFetchText } = opts;
  const collected = nowUtcIso();
  const currentHour = nowLocalParts(now).hourStr;
  const html = await fetchText(config.BUONKUOP_URL);

  const blocks = html.split(/<h5[^>]*class="[^"]*card-title[^"]*"[^>]*>/i).slice(1);
  if (blocks.length === 0) {
    throw new Error("Không tìm thấy khối trạm nào trong HTML nguồn");
  }

  const rows = [];
  const seen = new Set();
  const reservoirs = new Set();

  for (const block of blocks) {
    const nameMatch = /^([\s\S]*?)<\/h5>/i.exec(block);
    if (!nameMatch) continue;
    const station = cleanHtml(nameMatch[1]);
    if (!station) continue;
    const body = block.slice(nameMatch[0].length);
    const tableMatch = /<table[\s\S]*?<\/table>/i.exec(body);
    if (!tableMatch) continue;
    const trs = [...tableMatch[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => m[0]);
    if (trs.length < 2) continue;

    const header = [...trs[0].matchAll(/<th[\s\S]*?<\/th>/gi)].map((c) => cleanHtml(c[0]));
    if (header.length === 0) continue;
    if (header.includes("MNH")) reservoirs.add(station);

    for (const tr of trs.slice(1)) {
      const cells = [...tr.matchAll(/<td[\s\S]*?<\/td>/gi)].map((c) => cleanHtml(c[0]));
      if (cells.length === 0) continue;

      if (
        header[0].toLowerCase().startsWith("ký hiệu") ||
        header[0].toLowerCase().startsWith("ky hieu")
      ) {
        const pname = cells.length > 1 ? cells[1] : "";
        if (!pname) continue;
        const value = cells.length > 2 ? parseNum(cells[2]) : null;
        const note = cells.length > 3 ? cells[3] : null;
        rows.push({
          source: SOURCE,
          station: pname,
          ts: currentHour,
          metric: "water_level_m",
          value,
          value_text: note ? `Cao độ sân/đường: ${note}` : null,
          unit: "m",
          collected_at: collected,
        });
        seen.add(pname);
        continue;
      }

      const parsedTs = parseTs(cells[0], now);
      if (!parsedTs) continue;
      const tsStr = parsedTs.ts;

      if (station.toLowerCase().startsWith("ttv ")) {
        const value = cells.length > 1 ? parseNum(cells[1]) : null;
        if (value === null) continue;
        rows.push({
          source: SOURCE,
          station,
          ts: tsStr,
          metric: "water_level_m",
          value,
          value_text: "Mực nước quan trắc KTTV",
          unit: "m",
          collected_at: collected,
        });
        seen.add(station);
        continue;
      }

      for (let idx = 1; idx < header.length; idx++) {
        const code = header[idx].trim();
        const meta = COLUMNS[code];
        if (!meta || idx >= cells.length) continue;
        const value = parseNum(cells[idx]);
        if (value === null) continue;
        const [metric, _label, unit] = meta;
        rows.push({
          source: SOURCE,
          station,
          ts: tsStr,
          metric,
          value,
          value_text: null,
          unit,
          collected_at: collected,
        });
      }
      seen.add(station);
    }
  }

  const pump = pumpRows(html, now, collected);
  rows.push(...pump);
  for (const r of pump) seen.add(r.station);

  if (!rows.some((row) => Number.isFinite(row.value))) {
    throw new Error("Nguồn Buôn Kuốp không trả về số đo hợp lệ");
  }

  const stations = [...seen].sort().map((station) => ({
    source: SOURCE, station, extra: config.BUONKUOP_URL, updated_at: collected,
  }));
  conn.beginImmediate();
  try {
    upsertStations(conn, stations, { commit: false });
    setStationProfiles(conn, [...reservoirs].map((station) => ["reservoir", null, SOURCE, station]));
    const changed = upsertReadings(conn, rows, runId, { commit: false });
    conn.commit();
    return changed;
  } catch (err) {
    conn.rollback();
    throw err;
  }
}

module.exports = {
  SOURCE,
  COLUMNS,
  defaultFetchText,
  cleanHtml,
  parseNum,
  parseTs,
  pumpRows,
  collect,
};
