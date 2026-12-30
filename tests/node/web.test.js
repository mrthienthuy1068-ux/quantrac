"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const ExcelJS = require("exceljs");

const config = require("../../node/config");
const db = require("../../node/db");
const { createApp } = require("../../node/web");
const { hasAnyReadings, cleanupInterruptedRuns, missingOrFailedSources, startScheduler } = require("../../node/scheduler");
const { hourStr, todayLocal } = require("../../node/util");
const { createTempContext } = require("./helpers");

async function startTestServer(ctx) {
  config.WEB_USER = "";
  config.WEB_PASS = "";
  const readings = [];
  for (const [name, source, metric] of [
    ["Alpha", "vrain", "rain_mm"],
    ["Beta", "vrain", "rain_mm"],
    ["TTV River", "buonkuop", "water_level_m"],
  ]) {
    for (const [hour, value] of [
      [8, 0],
      [10, 5],
    ]) {
      readings.push({
        source,
        station: name,
        metric,
        ts: `2026-12-07 ${String(hour).padStart(2, "0")}:00`,
        value,
        value_text: null,
      });
    }
  }
  readings.push({
    source: "buonkuop",
    station: "TTV River",
    metric: "water_level_m",
    ts: "2026-12-07 08:15",
    value: 999,
    value_text: null,
  });
  db.upsertReadings(ctx.conn, readings);
  ctx.conn.run("UPDATE stations SET city='Dak Lak' WHERE station='Alpha'");
  ctx.conn.run("UPDATE stations SET city='Gia Lai' WHERE station='Beta'");

  const app = createApp();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("matrix rejects invalid filters", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const queries = [
      "from=invalid",
      "from=2026-12-08&to=2026-12-07",
      "from=2026-01-01&to=2026-12-31",
      "from=0100-05-01&to=0100-05-01",
      "source=bad",
      "metric=bad",
      "page_size=101",
    ];
    for (const q of queries) {
      const res = await fetch(`${srv.baseUrl}/api/matrix?${q}`);
      assert.ok([400, 422].includes(res.status), `Expected 400/422 for ${q}, got ${res.status}`);
    }
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("matrix paginates complete station series", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const first = await (await fetch(`${srv.baseUrl}/api/matrix?from=2026-12-07&to=2026-12-07&page_size=1`)).json();
    assert.equal(first.total_groups, 3);
    assert.equal(first.total_readings, 6);
    assert.equal(first.groups.length, 1);
    assert.equal(first.groups[0].station, "Alpha");
    assert.equal(Object.keys(first.groups[0].values).length, 2);

    const second = await (
      await fetch(`${srv.baseUrl}/api/matrix?from=2026-12-07&to=2026-12-07&page_size=1&page=2`)
    ).json();
    assert.equal(second.groups[0].station, "Beta");
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("matrix filters and preserves zero", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const data = await (
      await fetch(`${srv.baseUrl}/api/matrix?from=2026-12-07&to=2026-12-07&city=Dak+Lak&metric=rain_mm`)
    ).json();
    assert.equal(data.total_groups, 1);
    assert.equal(data.groups[0].values["2026-12-07 08:00"].value, 0);
    assert.ok(data.times.includes("2026-12-07 09:00"));
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

async function kttvContext(t) {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  t.after(async () => {
    await srv.stop();
    ctx.cleanup();
  });
  const get = async (route) => (await fetch(srv.baseUrl + "/api/" + route)).json();
  return { conn: ctx.conn, get, baseUrl: srv.baseUrl };
}

test("KTTV prioritizes water levels before pagination", async (t) => {
  const { conn, get } = await kttvContext(t);
  db.upsertReadings(conn, [
    ...Array.from({ length: 30 }, (_, n) => ({
      source: "vrain", station: "Rain " + n, metric: "rain_mm", ts: "2026-12-07 08:00", value: 2,
    })),
    { source: "vgtb", station: "kttv/71521", metric: "water_level_m", ts: "2026-12-07 08:00", value: -0.25 },
  ]);
  db.setStationProfiles(conn, [["kttv", "Cẩm Lệ", "vgtb", "kttv/71521"]]);
  const query = "from=2026-12-07&to=2026-12-07&category=kttv";
  const matrix = await get("matrix?" + query + "&page_size=2");
  assert.equal(matrix.total_groups, 34);
  assert.deepEqual(matrix.groups.map((g) => g.station).sort(), ["Cẩm Lệ", "TTV River"]);
  const { rows } = await get("rows?" + query + "&limit=3");
  assert.deepEqual(rows.map((r) => r.metric_code), Array(3).fill("water_level_m"));
  assert.ok(rows.every((r) => r.ts.endsWith(":00")));
});

test("KTTV matrix keeps gauges without readings in range", async (t) => {
  const { conn, get } = await kttvContext(t);
  for (const code of "ABCD") {
    conn.run("INSERT INTO stations(source,station,uuid,city) VALUES ('vgtb',?,?,?)",
      "kttv/" + code, code, "AB".includes(code) ? "Hue" : "Da Nang");
    db.setStationProfiles(conn, [["kttv", "AB".includes(code) ? "Trùng tên" : code, "vgtb", "kttv/" + code]]);
  }
  db.upsertReadings(conn, [
    ["A", "water_level_m", "06"], ["C", "water_level_m", "07"], ["D", "discharge_m3s", "07"],
  ].map(([code, metric, day]) => ({ source: "vgtb", station: "kttv/" + code, metric, ts: "2026-12-" + day + " 08:00", value: 0 })));
  const date = "from=2026-12-07&to=2026-12-07";
  const matrix = "matrix?" + date + "&category=kttv";
  for (const mode of ["latest", "history"]) {
    const data = await get(matrix + "&source=vgtb&metric=water_level_m&mode=" + mode);
    assert.deepEqual([data.total_groups, data.total_readings], [3, 1]);
    const gauges = Object.fromEntries(data.groups.map((g) => [g.uuid, g]));
    assert.deepEqual([gauges.A.station, gauges.B.station], ["Trùng tên", "Trùng tên"]);
    assert.notEqual(gauges.A.station_id, gauges.B.station_id);
    assert.deepEqual([gauges.A.values, gauges.B.values], [{}, {}]);
    assert.equal(gauges.C.values["2026-12-07 08:00"].value, 0);
  }
  assert.equal((await get(matrix + "&city=Hue&station=ng+t")).total_groups, 2);
  assert.equal((await get(matrix + "&city=Hue&station=C")).total_groups, 0);
  const first = await get(matrix + "&page_size=4");
  assert.deepEqual([first.total_groups, first.total_readings], [7, 8]);
  assert.deepEqual(first.groups.map((g) => g.metric), Array(4).fill("water_level_m"));
  const second = await get(matrix + "&page_size=4&page=2");
  assert.deepEqual(second.groups.map((g) => g.metric), ["rain_mm", "rain_mm", "discharge_m3s"]);
  assert.equal((await get(matrix + "&metric=rain_mm")).total_groups, 2);
  assert.equal((await get("matrix?" + date + "&source=vgtb")).total_groups, 4);
  assert.equal((await get("matrix?" + date)).total_groups, 5);
  const rows = await get("rows?" + date + "&source=vgtb&category=kttv");
  assert.equal(rows.total, 2);
  assert.equal(rows.raw_total, 2);
});

test("VGTB gauge search by name, code and city matches across views", async (t) => {
  const { conn, get, baseUrl } = await kttvContext(t);
  // The reservoir and rain station share location and code, but only the KTTV
  // station should match these terms through the broadened search.
  const categories = ["kttv", "reservoir"];
  db.upsertReadings(conn, categories.map((category) => ({
    source: "vgtb", station: category + "/71521", metric: "water_level_m", ts: "2026-12-07 08:00", value: 0,
  })));
  db.setStationProfiles(conn, categories.map((category) => [category, "Cẩm Lệ", "vgtb", category + "/71521"]));
  conn.run("UPDATE stations SET city='TP. Đà Nẵng', uuid='71521' WHERE source IN ('vrain', 'vgtb')");
  for (const term of ["cam le", "71521", "da nang"]) {
    const station = encodeURIComponent(term);
    const query = "from=2026-12-07&to=2026-12-07&station=" + station;
    const rows = await get("rows?" + query);
    assert.deepEqual([rows.total, rows.raw_total], [1, 1]);
    assert.deepEqual(rows.rows.map((r) => [r.source, r.category]), [["vgtb", "kttv"]]);
    for (const source of ["", "&source=vgtb"]) {
      const stations = await get("stations?q=" + station + source);
      assert.deepEqual(stations.map((s) => s.category), ["kttv"]);
    }
    assert.equal((await get("matrix?" + query)).total_groups, 1);
    for (const category of ["", "kttv", "reservoir"]) {
      const missing = await get("matrix?category=" + category + "&from=2026-12-08&to=2026-12-08&station=" + station);
      const expected = category === "reservoir" ? [] : [["Cẩm Lệ", {}]];
      assert.deepEqual(missing.groups.map((g) => [g.station, g.values]), expected);
      assert.equal(missing.total_readings, 0);
    }
    const response = await fetch(baseUrl + "/export.xlsx?" + query);
    assert.equal(response.headers.get("X-Rows"), "1");
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(await response.arrayBuffer());
    assert.equal(wb.getWorksheet("VGTB").getRow(2).getCell(1).value, "Cẩm Lệ");
  }
  for (const term of ["%", "_"]) assert.deepEqual(await get("stations?q=" + encodeURIComponent(term)), []);
});

test("VGTB level filter and latest valid level are independent of other metrics", async (t) => {
  const { conn, get } = await kttvContext(t);
  const fields = await get("filters?source=vgtb&category=kttv");
  assert.deepEqual(fields.metrics.map((m) => m.id), ["water_level_m"]);
  db.upsertReadings(conn, [
    ["kttv/A", "water_level_m", "08:00", 1.25], ["kttv/A", "water_level_m", "09:00", 0],
    ["kttv/A", "water_level_m", "10:00", null], ["kttv/A", "discharge_m3s", "11:00", 12],
    ["kttv/B", "discharge_m3s", "11:00", 4],
  ].map(([station, metric, stamp, value]) => ({ source: "vgtb", station, metric, ts: "2026-12-07 " + stamp, value })));
  db.setStationProfiles(conn, ["A", "B"].map((code) => ["kttv", code, "vgtb", "kttv/" + code]));
  const [a, b] = await get("stations?source=vgtb&category=kttv");
  assert.equal(a.last_ts, "2026-12-07 11:00");
  assert.equal(a.last_level_ts, "2026-12-07 09:00");
  assert.equal(a.last_level_m, 0);
  assert.equal(b.last_level_m, null);
  assert.equal(b.last_level_ts, null);
});

test("legacy rows filters exact hour in SQL", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const data = await (
      await fetch(`${srv.baseUrl}/api/rows?from=2026-12-07&to=2026-12-07&source=buonkuop&limit=1&offset=1`)
    ).json();
    assert.equal(data.total, 2);
    assert.equal(data.raw_total, 3);
    assert.equal(data.rows.length, 1);
    assert.equal(data.rows[0].ts, "2026-12-07 10:00");
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("series represents gap as null", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const sid = ctx.conn.get("SELECT id FROM stations WHERE station='Alpha'").id;
    const res = await fetch(`${srv.baseUrl}/api/series?station_id=${sid}&metric=rain_mm&from=2026-12-07&to=2026-12-07`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const points = new Map(body.points.map((p) => [p.ts, p.value]));
    assert.equal(points.get("2026-12-07 08:00"), 0);
    assert.equal(points.get("2026-12-07 09:00"), null);
    assert.equal(points.get("2026-12-07 10:00"), 5);
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("series uses only the matching gauge water level threshold", async (t) => {
  const { conn, get } = await kttvContext(t);
  for (const [key, river, bd1] of [
    ["kttv/A", "Thu Bồn", 1.75], ["kttv/B", "Cẩm Lệ", 0],
    ["kttv/C", "Thu Bồn", null], ["reservoir/A", "Thu Bồn", 20],
  ]) {
    conn.run("INSERT INTO stations(source,station,extra) VALUES ('vgtb',?,json_object('river',?,'bd1',?))",
      key, river, bd1);
    db.setStationProfiles(conn, [[key.split("/")[0], "Trùng tên", "vgtb", key]]);
  }
  async function station(key, metric = "water_level_m") {
    const { id } = conn.get("SELECT id FROM stations WHERE station=?", key);
    return (await get("series?station_id=" + id + "&metric=" + metric)).station;
  }
  const gauge = await station("kttv/A");
  assert.deepEqual([gauge.river, gauge.bd1], ["Thu Bồn", 1.75]);
  assert.equal((await station("kttv/B")).bd1, 0);
  assert.equal((await station("kttv/C")).bd1, null);
  assert.equal((await station("kttv/A", "discharge_m3s")).bd1, null);
  assert.equal((await station("reservoir/A")).bd1, null);
  assert.equal((await station("TTV River")).bd1, null);
});

test("station and filter options follow city and source", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const rows = await (await fetch(`${srv.baseUrl}/api/stations?source=vrain&city=Dak+Lak`)).json();
    assert.deepEqual(
      rows.map((r) => r.station),
      ["Alpha"]
    );
    const filters = await (await fetch(`${srv.baseUrl}/api/filters?source=vrain`)).json();
    assert.deepEqual(filters.cities, ["Dak Lak", "Gia Lai"]);
    assert.ok(filters.metrics.some((m) => m.id === "rain_mm"));

    const cityFilters = await (await fetch(`${srv.baseUrl}/api/filters?city=Dak+Lak`)).json();
    assert.deepEqual(new Set(cityFilters.metrics.map((m) => m.id)), new Set(["rain_mm", "rain_counter_mm"]));
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("summary tracks error for each source and runs paginate", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "+00:00");
    ctx.conn.run(
      "INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)",
      "vrain",
      now,
      now,
      "error",
      0,
      "network error"
    );
    ctx.conn.run(
      "INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)",
      "buonkuop",
      now,
      now,
      "ok",
      1,
      "saved"
    );
    const data = await (await fetch(`${srv.baseUrl}/api/summary`)).json();
    assert.equal(data.vrain.status, "error");
    assert.equal(data.buonkuop.last_success, now);
    assert.equal(data.timezone, "Asia/Ho_Chi_Minh");
    assert.equal(data.today, todayLocal());

    ctx.conn.run("INSERT INTO runs(source,status,rows,message) VALUES('vrain','ok',1,'saved 2')");
    const runs = await (await fetch(`${srv.baseUrl}/api/runs?source=vrain&page_size=1&page=2`)).json();
    assert.equal(runs.total, 2);
    assert.equal(runs.runs.length, 1);
    assert.equal(runs.runs[0].source, "vrain");
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("auth protects data routes and home serves separate static assets", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const home = await fetch(`${srv.baseUrl}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes("/static/app.css"));
    assert.ok(html.includes("/static/app.js"));

    config.WEB_USER = "viewer";
    config.WEB_PASS = "test-password";
    for (const route of ["/api/matrix", "/api/series?station_id=1&metric=rain_mm", "/api/runs", "/api/filters"]) {
      const res = await fetch(`${srv.baseUrl}${route}`);
      assert.equal(res.status, 401);
    }
    const authHeader = "Basic " + Buffer.from("viewer:test-password").toString("base64");
    const okRes = await fetch(`${srv.baseUrl}/api/filters`, { headers: { Authorization: authHeader } });
    assert.equal(okRes.status, 200);

    const health = await fetch(`${srv.baseUrl}/health`);
    assert.equal(health.status, 200);
  } finally {
    config.WEB_USER = "";
    config.WEB_PASS = "";
    await srv.stop();
    ctx.cleanup();
  }
});

test("parallel dashboard requests succeed with request-local connections", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const routes = Array.from({ length: 5 }, () => [
      "/api/summary",
      "/api/matrix",
      "/api/runs",
      "/api/filters",
    ]).flat();
    const statuses = await Promise.all(routes.map(async (p) => (await fetch(`${srv.baseUrl}${p}`)).status));
    assert.deepEqual(statuses, Array(routes.length).fill(200));
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("export matches filters and cleans up temporary file after completion and disconnect", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const res = await fetch(`${srv.baseUrl}/export.xlsx?from=2026-12-07&to=2026-12-07&city=Dak+Lak&metric=rain_mm`);
    assert.equal(res.status, 200);
    const buf = Buffer.from(await res.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const vrainSheet = wb.getWorksheet("Vrain");
    const names = [];
    vrainSheet.eachRow((row, idx) => {
      if (idx > 1) names.push(row.getCell(1).value);
    });
    assert.deepEqual(names, ["Alpha"]);
    assert.deepEqual(fs.readdirSync(path.join(ctx.tmpDir, "exports")), []);

    // Aborted client transfer cleanup
    const url = new URL(`${srv.baseUrl}/export.xlsx?from=2026-12-07&to=2026-12-07`);
    await new Promise((resolve) => {
      const req = http.get(url, (incoming) => {
        incoming.destroy();
        setTimeout(resolve, 150);
      });
      req.on("error", () => resolve());
    });
    assert.deepEqual(fs.readdirSync(path.join(ctx.tmpDir, "exports")), []);
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("maximum valid date does not overflow and first counter capture has latest timestamp", async () => {
  const ctx = createTempContext();
  const srv = await startTestServer(ctx);
  try {
    const maxRes = await fetch(`${srv.baseUrl}/api/matrix?from=9999-12-31&to=9999-12-31`);
    assert.equal(maxRes.status, 200);
    assert.equal((await maxRes.json()).total_groups, 0);

    ctx.conn.run("DELETE FROM readings WHERE station_id IN (SELECT id FROM stations WHERE source='vrain')");
    const stamp = hourStr();
    db.upsertReadings(ctx.conn, [
      { source: "vrain", station: "Alpha", ts: stamp, metric: "rain_counter_mm", value: 15, value_text: null },
    ]);
    const summary = (await (await fetch(`${srv.baseUrl}/api/summary`)).json()).vrain;
    assert.equal(summary.last_ts, stamp);
    assert.equal(summary.status, "ok");
  } finally {
    await srv.stop();
    ctx.cleanup();
  }
});

test("scheduler detects empty DB and respects disabled mode", () => {
  const ctx = createTempContext();
  const prevSched = process.env.QUANTRAC_SCHEDULER;
  try {
    assert.equal(hasAnyReadings(path.join(ctx.tmpDir, "quantrac.db")), false);
    db.upsertReadings(ctx.conn, [
      { source: "vrain", station: "Alpha", ts: "2026-12-07 08:00", metric: "rain_mm", value: 1, value_text: null },
    ]);
    assert.equal(hasAnyReadings(path.join(ctx.tmpDir, "quantrac.db")), true);

    process.env.QUANTRAC_SCHEDULER = "false";
    const sched = startScheduler({ dbPath: path.join(ctx.tmpDir, "quantrac.db") });
    assert.equal(sched.tasks.length, 0);
    sched.stop();
  } finally {
    if (prevSched === undefined) delete process.env.QUANTRAC_SCHEDULER;
    else process.env.QUANTRAC_SCHEDULER = prevSched;
    ctx.cleanup();
  }
});

test("scheduler cleans up interrupted runs and retries missing or failed sources on startup", async () => {
  const ctx = createTempContext();
  const prevSched = process.env.QUANTRAC_SCHEDULER;
  const prevOnStart = process.env.QUANTRAC_COLLECT_ON_START;
  const prevVgtb = process.env.VGTB_CONFIG;
  const dbPath = path.join(ctx.tmpDir, "quantrac.db");
  try {
    db.upsertReadings(ctx.conn, [
      { source: "vrain", station: "Alpha", ts: "2026-12-07 08:00", metric: "rain_mm", value: 1, value_text: null },
    ]);
    db.logRun(ctx.conn, "vrain", "ok", 1, "1 dòng thay đổi", "2026-12-07T01:00:00Z", "2026-12-07T01:00:01Z");
    const stuckId = db.logRun(ctx.conn, "buonkuop", "running", 0, "", "2026-12-07T01:00:00Z", null);

    process.env.QUANTRAC_SCHEDULER = "true";
    process.env.QUANTRAC_COLLECT_ON_START = "if-empty";
    process.env.VGTB_CONFIG = "";

    const calls = [];
    const sched = startScheduler({
      dbPath,
      runCollect: async (opts) => {
        calls.push(opts);
        return [];
      },
      runExport: async () => {},
    });
    try {
      const stuck = ctx.conn.get("SELECT status, finished_at, message FROM runs WHERE id=?", stuckId);
      assert.equal(stuck.status, "error");
      assert.ok(stuck.finished_at);
      assert.match(stuck.message, /khởi động lại/i);

      assert.deepEqual(missingOrFailedSources(dbPath), ["buonkuop"]);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].sources, ["buonkuop"]);
      assert.equal(cleanupInterruptedRuns(dbPath), 0);
    } finally {
      sched.stop();
    }
  } finally {
    if (prevSched === undefined) delete process.env.QUANTRAC_SCHEDULER;
    else process.env.QUANTRAC_SCHEDULER = prevSched;
    if (prevOnStart === undefined) delete process.env.QUANTRAC_COLLECT_ON_START;
    else process.env.QUANTRAC_COLLECT_ON_START = prevOnStart;
    if (prevVgtb === undefined) delete process.env.VGTB_CONFIG;
    else process.env.VGTB_CONFIG = prevVgtb;
    ctx.cleanup();
  }
});
