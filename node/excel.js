"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");

const config = require("./config");
const { connect } = require("./db");
const { CATEGORIES, METRIC_LABELS, METRIC_UNITS, SOURCE_LABELS, SOURCE_SHEETS, metricLabel } = require("./metrics");
const { dayBounds, observationTs: fmtTs, nowLocalParts } = require("./util");

const MAX_COLUMNS = 16_384;
const READINGS_JOIN = "FROM readings r JOIN monitoring_stations s ON s.id = r.station_id";

function timestampHeader(times) {
  return [...times].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function selection(sources, lo, hi, stationLike, city, metric, category) {
  const placeholders = sources.map(() => "?").join(",");
  const clauses = [`s.source IN (${placeholders})`, "r.ts BETWEEN ? AND ?"];
  const params = [...sources, lo, hi];
  if (stationLike) {
    const literal = String(stationLike)
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    clauses.push("s.station LIKE ? ESCAPE '\\'");
    params.push(`%${literal}%`);
  }
  if (city) {
    clauses.push("s.city = ?");
    params.push(city);
  }
  if (metric) {
    clauses.push("r.metric = ?");
    params.push(metric);
  }
  if (category) {
    clauses.push("s.category = ?");
    params.push(category);
  }
  return [clauses.join(" AND "), params];
}

function* fetchRows(
  conn,
  sources,
  start = null,
  end = null,
  stationLike = null,
  { city = null, metric = null, category = null } = {}
) {
  const [lo, hi] = dayBounds(start, end);
  const activeSources =
    sources && sources.length > 0 ? [...sources] : Object.keys(SOURCE_SHEETS);
  const [where, params] = selection(activeSources, lo, hi, stationLike, city, metric, category);
  const sql = `
    SELECT s.source, s.station, s.city, s.lat, s.lng,
           r.ts, r.metric, r.value, r.value_text
    ${READINGS_JOIN}
    WHERE ${where}
    ORDER BY s.source, r.ts, s.station, r.metric
  `;
  for (const r of conn.all(sql, ...params)) {
    yield {
      source: r.source,
      station: r.station,
      ts: fmtTs(r.ts),
      metric: r.metric,
      value: r.value,
      value_text: r.value_text,
      unit: METRIC_UNITS[r.metric] || "",
      city: r.city,
      lat: r.lat,
      lng: r.lng,
    };
  }
}

function createMatrixSheets(wb, source, timestamps, maxColumns) {
  let coordinates = source === "vrain" ? ["Tỉnh / Thành", "Vĩ độ", "Kinh độ"] : [];
  if (source === "vgtb") coordinates = ["Mã trạm / hồ", "Nhóm quan trắc", "Tỉnh / Thành"];
  const timeCapacity = Math.max(1, maxColumns - 3 - coordinates.length);
  const title = SOURCE_SHEETS[source];
  const sheets = [];
  const total = timestamps.length || 1;

  for (let offset = 0, part = 1; offset < total; offset += timeCapacity, part += 1) {
    const times = timestamps.slice(offset, offset + timeCapacity);
    const name = part === 1 ? title : `${title}_${part}`;
    const ws = wb.addWorksheet(name, { views: [{ state: "frozen", ySplit: 1 }] });
    const cols = [{ width: 34 }, { width: 24 }, { width: 10 }];
    for (let i = 0; i < times.length; i++) cols.push({ width: 16 });
    if (coordinates.length) {
      cols.push({ width: 18 }, { width: 11 }, { width: 11 });
    }
    ws.columns = cols;
    ws.addRow(["Trạm", "Chỉ số", "Đơn vị", ...times.map(fmtTs), ...coordinates]).commit();
    sheets.push({ ws, times });
  }
  return sheets;
}

function writeMatrix(wb, conn, source, lo, hi, stationLike, city, metric, category, maxColumns) {
  const [where, params] = selection([source], lo, hi, stationLike, city, metric, category);
  const timestamps = timestampHeader(
    conn.all(`SELECT DISTINCT r.ts ${READINGS_JOIN} WHERE ${where}`, ...params).map((r) => r.ts)
  );
  const sheets = createMatrixSheets(wb, source, timestamps, maxColumns);

  const groups = conn.all(
    `SELECT s.id, s.station, s.city, s.lat, s.lng, s.uuid, s.category, r.metric
     ${READINGS_JOIN}
     WHERE ${where}
     GROUP BY s.id, r.metric
     ORDER BY vi_sort(s.city), vi_sort(s.station), vi_sort(r.metric), s.station, r.metric, s.id`,
    ...params
  );

  const readingsStmt = conn.prepare(
    "SELECT ts, value, value_text FROM readings WHERE station_id = ? AND metric = ? AND ts BETWEEN ? AND ?"
  );

  let count = 0;
  for (const group of groups) {
    const readings = readingsStmt.all(group.id, group.metric, lo, hi);
    const values = new Map();
    for (const r of readings) {
      values.set(r.ts, r.value !== null ? r.value : r.value_text);
    }
    count += values.size;
    const labels = [group.station, metricLabel(group.metric), METRIC_UNITS[group.metric] || ""];
    let coords = source === "vrain" ? [group.city, group.lat, group.lng] : [];
    if (source === "vgtb") coords = [group.uuid, CATEGORIES[group.category], group.city];
    for (const { ws, times } of sheets) {
      ws.addRow([...labels, ...times.map((ts) => (values.has(ts) ? values.get(ts) : null)), ...coords]).commit();
    }
  }

  for (const { ws } of sheets) {
    ws.commit();
  }
  return count;
}

function writeInfo(wb, exportedAtStr, counts, start, end, stationLike, city, metric, category) {
  const info = wb.addWorksheet("ThongTin");
  const rows = [
    ["Thông tin xuất dữ liệu"],
    ["Xuất lúc", exportedAtStr],
    ["Từ ngày", start || "(tất cả)"],
    ["Đến ngày", end || "(tất cả)"],
    ["Lọc trạm", stationLike || "(tất cả)"],
    ["Lọc tỉnh / thành", city || "(tất cả)"],
    ["Lọc chỉ số", metric || "(tất cả)"],
    ["Nhóm quan trắc", CATEGORIES[category] || "(tất cả)"],
    [],
    ["Nguồn", "Số dòng"],
  ];
  for (const [source, count] of Object.entries(counts)) {
    rows.push([SOURCE_LABELS[source] || source, count]);
  }
  rows.push([]);
  rows.push(["Chỉ số", "Mô tả", "Cách đọc"]);
  const notes = {
    rain_mm:
      "Chênh lệch giữa bộ đếm mới nhất và mốc tính mưa trong giờ. Ô chữ ghi lý do khi chưa tính được.",
    rain_counter_mm:
      "Số đo mưa cộng dồn do Vrain cung cấp tại lần lấy mẫu gần nhất của mốc giờ.",
  };
  for (const [key, label] of Object.entries(METRIC_LABELS)) {
    rows.push([key, label, notes[key] || null]);
  }
  rows.push([]);
  rows.push(["Giờ trong file là giờ Việt Nam (UTC+7)."]);
  rows.push(["Ô trống biểu thị thiếu mẫu hoặc thiếu giá trị. Số 0 là giá trị quan trắc."]);
  rows.push(["BuonKuop giữ các mẫu gốc 15 phút và các mã LLMT/LLGS từ trang nguồn."]);

  for (const row of rows) {
    info.addRow(row).commit();
  }
  info.commit();
}

async function buildWorkbook(
  sources = null,
  start = null,
  end = null,
  stationLike = null,
  outPath = null,
  {
    city = null,
    metric = null,
    category = null,
    maxColumns = MAX_COLUMNS,
    now = new Date(),
    exportDir = null,
    dbPath = config.DB_PATH,
  } = {}
) {
  config.ensureDataDirs();
  const [lo, hi] = dayBounds(start, end);
  const local = nowLocalParts(now);

  const destination = outPath ? path.resolve(String(outPath)) : null;
  const parent = destination ? path.dirname(destination) : exportDir || config.EXPORT_DIR;
  fs.mkdirSync(parent, { recursive: true });

  const tmpPath = path.join(
    parent,
    `quantrac_${local.stamp}_${crypto.randomBytes(6).toString("hex")}.xlsx`
  );

  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: tmpPath,
    useSharedStrings: true,
    useStyles: true,
  });

  let counts;
  try {
    const conn = connect(dbPath);
    try {
      conn.begin();
      let activeSources = [...new Set((sources || []).filter((s) => Object.hasOwn(SOURCE_SHEETS, s)))];
      if (!activeSources.length) {
        if (category) {
          activeSources = conn.all("SELECT DISTINCT source FROM monitoring_stations WHERE category=? ORDER BY source", category).map((r) => r.source);
        } else {
          activeSources = ["vrain", "buonkuop"];
          if (conn.get("SELECT 1 FROM stations WHERE source='vgtb' LIMIT 1")) activeSources.push("vgtb");
        }
      }
      counts = {};
      for (const source of activeSources) {
        counts[source] = writeMatrix(
          wb,
          conn,
          source,
          lo,
          hi,
          stationLike,
          city,
          metric,
          category,
          maxColumns
        );
      }
      conn.commit();
    } finally {
      conn.close();
    }

    writeInfo(wb, local.datetimeSpace, counts, start, end, stationLike, city, metric, category);
    await wb.commit();
    if (destination) {
      fs.renameSync(tmpPath, destination);
    }
    return { path: destination || tmpPath, counts };
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}

if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    const sources = [];
    let start = null;
    let end = null;
    let out = null;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--from") start = argv[++i] || null;
      else if (argv[i] === "--to") end = argv[++i] || null;
      else if (argv[i] === "--source" && argv[i + 1]) sources.push(argv[++i]);
      else if (argv[i] === "--out") out = argv[++i] || null;
    }
    const { path: filePath, counts } = await buildWorkbook(
      sources.length ? sources : null,
      start,
      end,
      null,
      out
    );
    console.log(filePath, counts);
  })();
}

module.exports = {
  MAX_COLUMNS,
  timestampHeader,
  fetchRows,
  buildWorkbook,
};
