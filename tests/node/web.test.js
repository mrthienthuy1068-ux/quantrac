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
const { hasAnyReadings, startScheduler } = require("../../node/scheduler");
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
