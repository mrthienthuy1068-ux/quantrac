"use strict";

const fs = require("node:fs");
const path = require("node:path");
const config = require("./config");
const { METRIC_UNITS, SOURCE_LABELS, metricLabel } = require("./metrics");
const { dayBounds, observationTs: fmtTs, nowLocalParts } = require("./util");

const HOURLY =
  "NOT (s.source='buonkuop' AND lower(s.station) LIKE 'ttv %' AND r.ts % 3600 != 0)";
const JOIN = "FROM readings r JOIN monitoring_stations s ON s.id=r.station_id";
const ORDER =
  "CASE s.source WHEN 'vrain' THEN 0 ELSE 1 END, vi_sort(s.city), vi_sort(s.station), s.id, r.metric";
const MISSING_KTTV = fs.readFileSync(path.join(__dirname, "../app/missing_kttv.sql"), "utf8");

function displayOrder(filters) {
  // Prioritize gauges before paging through potentially thousands of rain stations.
  return filters.category === "kttv" ? "CASE r.metric WHEN 'water_level_m' THEN 0 ELSE 1 END, " + ORDER : ORDER;
}

function likePattern(text) {
  return (
    "%" +
    String(text)
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_") +
    "%"
  );
}

function stationMatch(text) {
  // Preserve name matching elsewhere. Only VGTB gauges also search by
  // accent-insensitive name, station code or province.
  const clause = `(s.station LIKE ? ESCAPE '\\' OR (
    s.source='vgtb' AND s.category='kttv' AND (
      instr(vi_sort(s.station), NULLIF(vi_sort(?), '')) > 0
      OR instr(vi_sort(s.uuid), NULLIF(vi_sort(?), '')) > 0
      OR instr(vi_sort(s.city), NULLIF(vi_sort(?), '')) > 0
    )))`;
  return [clause, [likePattern(text), text, text, text]];
}

function predicate(filters, { display = true } = {}) {
  const clauses = ["r.ts BETWEEN ? AND ?"];
  const params = [...dayBounds(filters.start, filters.end)];
  for (const field of ["source", "city", "category"]) {
    const value = filters[field];
    if (value) {
      clauses.push(`s.${field}=?`);
      params.push(value);
    }
  }
  if (filters.station) {
    const [clause, search] = stationMatch(filters.station);
    clauses.push(clause);
    params.push(...search);
  }
  if (filters.metric) {
    clauses.push("r.metric=?");
    params.push(filters.metric);
  }
  if (display) {
    clauses.push(HOURLY);
  }
  return [clauses.join(" AND "), params];
}

function displayNote(filters) {
  if ((!filters.source || filters.source === "buonkuop") && (!filters.category || filters.category === "kttv")) {
    return "Trạm TTV của Buôn Kuốp chỉ hiện mẫu đúng :00. Excel giữ đầy đủ các mẫu gốc.";
  }
  return "";
}

function matrix(conn, filters, page = 1, pageSize = 25, latest = false) {
  const [where, params] = predicate(filters);
  const [lo, hi] = dayBounds(filters.start, filters.end);
  let grouped = `SELECT s.id AS station_id,r.metric,COUNT(*) AS n ${JOIN} WHERE ${where} GROUP BY s.id,r.metric`;
  // Include direct searches from "Tất cả" but leave the unfiltered landing page unchanged.
  if ((!filters.category || filters.category === "kttv") && (!filters.source || filters.source === "vgtb") &&
      (!filters.metric || filters.metric === "water_level_m") &&
      (filters.category || filters.source || filters.city || filters.station || filters.metric)) {
    grouped += " UNION ALL " + MISSING_KTTV;
    params.push(filters.city, filters.city, lo, hi);
    if (filters.station) {
      const [clause, search] = stationMatch(filters.station);
      grouped += " AND " + clause;
      params.push(...search);
    }
  }
  const counts = conn.get(
    `SELECT COUNT(*) AS groups, COALESCE(SUM(n),0) AS readings FROM (${grouped})`,
    ...params
  );
  const selected = conn.all(
    `SELECT r.station_id,s.station,s.source,s.city,s.category,s.uuid,r.metric ` +
      `FROM (${grouped}) r JOIN monitoring_stations s ON s.id=r.station_id ` +
      `ORDER BY ${displayOrder(filters)} LIMIT ? OFFSET ?`,
    ...params,
    pageSize,
    (page - 1) * pageSize
  );

  const times = new Set();
  if (!latest && counts.readings && filters.source !== "vgtb" && filters.category !== "irrigation") {
    for (let ts = lo; ts <= hi; ts += 3600) times.add(fmtTs(ts));
  }

  const valuesStmt = conn.prepare(
    `SELECT r.ts,r.value,r.value_text ${JOIN} WHERE r.station_id=? AND r.metric=? ` +
      `AND r.ts BETWEEN ? AND ? AND ${HOURLY} ORDER BY r.ts ${latest ? "DESC LIMIT 2" : "ASC"}`
  );

  const groups = [];
  for (const item of selected) {
    const group = {
      ...item,
      metric_label: metricLabel(item.metric),
      unit: METRIC_UNITS[item.metric] || "",
      values: {},
    };
    const rows = valuesStmt.all(item.station_id, item.metric, lo, hi);
    for (const r of rows) {
      const tsStr = fmtTs(r.ts);
      group.values[tsStr] = { value: r.value, text: r.value_text };
      times.add(tsStr);
    }
    groups.push(group);
  }

  return {
    groups,
    times: [...times].sort(),
    total_groups: counts.groups,
    total_readings: counts.readings,
    page,
    page_size: pageSize,
    from: filters.start,
    to: filters.end,
    display_note: displayNote(filters),
  };
}

function readingPage(conn, filters, limit, offset) {
  const [where, params] = predicate(filters);
  const total = conn.get(`SELECT COUNT(*) AS n ${JOIN} WHERE ${where}`, ...params).n;
  const [rawWhere, rawParams] = predicate(filters, { display: false });
  const rawTotal = conn.get(`SELECT COUNT(*) AS n ${JOIN} WHERE ${rawWhere}`, ...rawParams).n;

  const records = conn.all(
    `SELECT s.id AS station_id,s.source,s.station,s.city,s.category,s.uuid,r.ts,r.metric,r.value,r.value_text ${JOIN} ` +
      `WHERE ${where} ORDER BY ${displayOrder(filters)}, r.ts LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset
  );

  const rows = records.map((r) => ({
    station_id: r.station_id,
    source: r.source,
    station: r.station,
    city: r.city,
    category: r.category,
    uuid: r.uuid,
    ts: fmtTs(r.ts),
    metric: metricLabel(r.metric),
    metric_code: r.metric,
    value: r.value,
    text: r.value_text,
    unit: METRIC_UNITS[r.metric] || "",
  }));

  return {
    rows,
    total,
    raw_total: rawTotal,
    limit,
    offset,
    display_note: displayNote(filters),
  };
}

function series(conn, stationId, metric, start, end) {
  // Filter inside the join too so SQLite need not materialize the whole catalog.
  const station = conn.get(
    `SELECT s.id,s.station,s.source,s.city,s.category,s.uuid,v.river,
            CASE WHEN s.category='kttv' AND ?='water_level_m'
                      AND typeof(v.bd1) IN ('integer','real') THEN v.bd1 END AS bd1
     FROM monitoring_stations s
     LEFT JOIN (SELECT id,river,bd1 FROM vgtb_catalog WHERE id=?) v ON v.id=s.id
     WHERE s.id=?`,
    metric, stationId, stationId
  );
  if (!station) return null;

  const [lo, hi] = dayBounds(start, end);
  const records = conn.all(
    `SELECT r.ts,r.value,r.value_text ${JOIN} WHERE s.id=? AND r.metric=? ` +
      `AND r.ts BETWEEN ? AND ? AND ${HOURLY} ORDER BY r.ts`,
    stationId,
    metric,
    lo,
    hi
  );

  const values = new Map(records.map((r) => [r.ts, r]));
  const step = records.some((r) => r.ts % 3600 !== 0) ? 900 : 3600;
  const timeSet = new Set();
  if (station.source !== "vgtb") {
    for (let ts = lo; ts <= hi; ts += step) timeSet.add(ts);
  }
  for (const ts of values.keys()) {
    timeSet.add(ts);
  }
  const times = [...timeSet].sort((a, b) => a - b);

  const points = times.map((ts) => {
    const hit = values.get(ts);
    return {
      ts: fmtTs(ts),
      value: hit ? hit.value : null,
      text: hit ? hit.value_text : "Chưa có số liệu",
    };
  });

  return {
    station,
    metric,
    metric_label: metricLabel(metric),
    unit: METRIC_UNITS[metric] || "",
    points,
    from: start,
    to: end,
  };
}

function summary(conn, now = new Date()) {
  const local = nowLocalParts(now);
  const nowEpoch = now.getTime() / 1000;
  const out = {
    now: local.iso,
    today: local.dateStr,
    timezone: "Asia/Ho_Chi_Minh",
  };

  for (const [source, label] of Object.entries(SOURCE_LABELS)) {
    const totals = conn.get(
      `SELECT COALESCE(SUM(n),0) AS n, SUM(CASE WHEN n>0 THEN 1 ELSE 0 END) AS stations,
              MIN(first) AS first, MAX(last) AS last
       FROM (SELECT (SELECT COUNT(*) FROM readings r WHERE r.station_id=s.id) AS n,
                    (SELECT MIN(ts) FROM readings r WHERE r.station_id=s.id) AS first,
                    (SELECT MAX(ts) FROM readings r WHERE r.station_id=s.id) AS last
             FROM stations s WHERE s.source=?)`,
      source
    );
    const lastRun = conn.get(
      "SELECT * FROM runs WHERE source=? ORDER BY id DESC LIMIT 1",
      source
    );
    const completed = lastRun?.status === "running"
      ? conn.get("SELECT * FROM runs WHERE source=? AND status IN ('ok','error') ORDER BY id DESC LIMIT 1", source)
      : lastRun;
    const success = conn.get(
      "SELECT finished_at FROM runs WHERE source=? AND status='ok' ORDER BY id DESC LIMIT 1",
      source
    );

    const age = totals.last !== null ? Math.max(0, Math.floor((nowEpoch - totals.last) / 60)) : null;
    let status = age === null ? "empty" : age > 120 ? "stale" : "ok";
    if (source === "vgtb" && !config.VGTB_CONFIG && !lastRun && age === null) status = "unconfigured";
    if (lastRun && lastRun.status === "error") {
      status = "error";
    } else if (lastRun && lastRun.status === "running") {
      const startedMs = Date.parse(lastRun.started_at || "");
      if (Number.isFinite(startedMs)) {
        const runningAge = (now.getTime() - startedMs) / 1000;
        status = runningAge < 900 ? "running" : "stale";
      } else {
        status = "stale";
      }
    }

    out[source] = {
      label,
      rows: totals.n,
      stations: totals.stations || 0,
      first_ts: totals.first !== null ? fmtTs(totals.first) : null,
      last_ts: totals.last !== null ? fmtTs(totals.last) : null,
      age_minutes: age,
      status,
      last_run: lastRun,
      active_error: completed?.status === "error" ? completed : null,
      last_success: success ? success.finished_at : null,
    };
  }

  out.runs = conn.all("SELECT * FROM runs ORDER BY id DESC LIMIT 12");
  return out;
}

module.exports = {
  HOURLY,
  JOIN,
  ORDER,
  likePattern,
  stationMatch,
  predicate,
  matrix,
  readingPage,
  series,
  summary,
};
