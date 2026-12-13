"use strict";

const { METRIC_UNITS, SOURCE_LABELS, metricLabel } = require("./metrics");
const { dayBounds, fmtTs, nowLocalParts } = require("./util");

const HOURLY =
  "NOT (s.source='buonkuop' AND lower(s.station) LIKE 'ttv %' AND r.ts % 3600 != 0)";
const JOIN = "FROM readings r JOIN stations s ON s.id=r.station_id";
const ORDER =
  "CASE s.source WHEN 'vrain' THEN 0 ELSE 1 END, vi_sort(s.city), vi_sort(s.station), s.id, r.metric, r.ts";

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

function predicate(filters, { display = true } = {}) {
  const clauses = ["r.ts BETWEEN ? AND ?"];
  const params = [...dayBounds(filters.start, filters.end)];
  for (const field of ["source", "city"]) {
    const value = filters[field];
    if (value) {
      clauses.push(`s.${field}=?`);
      params.push(value);
    }
  }
  if (filters.station) {
    clauses.push("s.station LIKE ? ESCAPE '\\'");
    params.push(likePattern(filters.station));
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

function matrix(conn, filters, page = 1, pageSize = 25) {
  const [where, params] = predicate(filters);
  const grouped = `${JOIN} WHERE ${where} GROUP BY s.id,r.metric`;
  const counts = conn.get(
    `SELECT COUNT(*) AS groups, COALESCE(SUM(n),0) AS readings FROM (SELECT COUNT(*) AS n ${grouped})`,
    ...params
  );
  const selected = conn.all(
    `SELECT s.id AS station_id,s.station,s.source,s.city,r.metric ${grouped} ` +
      `ORDER BY ${ORDER} LIMIT ? OFFSET ?`,
    ...params,
    pageSize,
    (page - 1) * pageSize
  );

  const [lo, hi] = dayBounds(filters.start, filters.end);
  const times = new Set();
  for (let ts = lo; ts <= hi; ts += 3600) {
    times.add(fmtTs(ts));
  }

  const valuesStmt = conn.prepare(
    `SELECT r.ts,r.value,r.value_text ${JOIN} WHERE r.station_id=? AND r.metric=? ` +
      `AND r.ts BETWEEN ? AND ? AND ${HOURLY} ORDER BY r.ts`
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
    display_note: "KTTV chỉ hiện mẫu đúng :00; Excel giữ đầy đủ mẫu gốc, kể cả 15 phút.",
  };
}

function readingPage(conn, filters, limit, offset) {
  const [where, params] = predicate(filters);
  const total = conn.get(`SELECT COUNT(*) AS n ${JOIN} WHERE ${where}`, ...params).n;
  const [rawWhere, rawParams] = predicate(filters, { display: false });
  const rawTotal = conn.get(`SELECT COUNT(*) AS n ${JOIN} WHERE ${rawWhere}`, ...rawParams).n;

  const records = conn.all(
    `SELECT s.id AS station_id,s.source,s.station,s.city,r.ts,r.metric,r.value,r.value_text ${JOIN} ` +
      `WHERE ${where} ORDER BY ${ORDER} LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset
  );

  const rows = records.map((r) => ({
    station_id: r.station_id,
    source: r.source,
    station: r.station,
    city: r.city,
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
    display_note: "KTTV chỉ hiện mẫu đúng :00; mọi mẫu 15 phút vẫn được lưu.",
  };
}

function series(conn, stationId, metric, start, end) {
  const station = conn.get("SELECT id,station,source,city FROM stations WHERE id=?", stationId);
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
  for (let ts = lo; ts <= hi; ts += step) {
    timeSet.add(ts);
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
    const success = conn.get(
      "SELECT finished_at FROM runs WHERE source=? AND status='ok' ORDER BY id DESC LIMIT 1",
      source
    );

    const age = totals.last !== null ? Math.max(0, Math.floor((nowEpoch - totals.last) / 60)) : null;
    let status = age === null ? "empty" : age > 120 ? "stale" : "ok";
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
  predicate,
  matrix,
  readingPage,
  series,
  summary,
};
