"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");
const { createTempContext } = require("./helpers");
const { createApp } = require("../../node/web");
const { collect } = require("../../node/collectors/vgtb");

const fixtures = path.resolve(__dirname, "../fixtures/vgtb");
const day = "from=2026-12-07&to=2026-12-07";

test("native API authenticates requests for all three groups", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  t.mock.method(require("../../node/config"), "VGTB_CONFIG", () => "api", { getter: true });
  const previousToken = process.env.VGTB_TOKEN;
  t.after(() => {
    if (previousToken === undefined) delete process.env.VGTB_TOKEN;
    else process.env.VGTB_TOKEN = previousToken;
  });
  delete process.env.VGTB_TOKEN;
  const catalog = { items: [], total: 0 };
  const routes = new Map([
    ["/api/v1/kttv/matrix", { time_headers: [], rows: [] }],
    ["/api/v1/reservoirs", catalog],
    ["/api/v1/reservoirs/observations/matrix", []],
    ["/api/v1/irrigation-reservoirs", catalog],
    ["/api/v1/irrigation-reservoirs/observations/matrix", []],
  ]);
  const requests = [];
  async function fetchJson(url, options) {
    requests.push(url.pathname);
    assert.equal(url.origin, "https://vgtb.thientaivietnam.com");
    assert.equal(options.redirect, "manual");
    if (options.headers.Authorization === "Bearer expired-test-token") return new Response(null, { status: 401 });
    assert.equal(options.headers.Authorization, "Bearer test-token");
    const payload = routes.get(url.pathname);
    assert.ok(routes.delete(url.pathname));
    return Response.json(payload);
  }
  await assert.rejects(collect(ctx.conn, { fetchJson }), /VGTB_TOKEN/);
  assert.deepEqual(requests, []);
  process.env.VGTB_TOKEN = "expired-test-token";
  await assert.rejects(collect(ctx.conn, { fetchJson }), /HTTP 401/);
  assert.deepEqual(requests, ["/api/v1/kttv/matrix"]);
  process.env.VGTB_TOKEN = "test-token";
  assert.equal(await collect(ctx.conn, { fetchJson }), 0);
  assert.equal(routes.size, 0);
});

test("VGTB preserves station identities, units and observation times through the web and Excel", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  t.mock.method(require("../../node/config"), "VGTB_CONFIG", () => path.join(fixtures, "feeds.json"), { getter: true });
  assert.equal(await collect(ctx.conn), 6);
  assert.equal(await collect(ctx.conn), 0);
  const server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const [category, expected] of [["kttv", 4], ["reservoir", 1], ["irrigation", 1]]) {
    const result = await (await fetch(base + "/api/rows?" + day + "&category=" + category)).json();
    assert.equal(result.total, expected);
    assert.equal(result.raw_total, expected);
    assert.ok(result.rows.every((r) => r.category === category));
  }
  const stations = await (await fetch(base + "/api/stations?source=vgtb&category=kttv")).json();
  assert.equal(new Set(stations.map((s) => s.id)).size, 2);
  const stationId = stations.find((s) => s.uuid === "01").id;
  const series = await (await fetch(base + "/api/series?" + day + "&station_id=" + stationId + "&metric=water_level_m")).json();
  assert.deepEqual(series.points.map((p) => [p.ts, p.value]), [
    ["2026-12-07 07:45", 1.5], ["2026-12-07 08:15:10", 0], ["2026-12-07 08:15:20", null],
  ]);
  const latest = await (await fetch(base + "/api/matrix?" + day + "&source=vgtb&category=kttv&mode=latest")).json();
  const group = latest.groups.find((g) => g.station_id === stationId);
  assert.deepEqual(Object.keys(group.values).sort(), ["2026-12-07 08:15:10", "2026-12-07 08:15:20"]);
  const options = await (await fetch(base + "/api/filters?category=irrigation")).json();
  assert.deepEqual(options.sources, ["vgtb"]);
  assert.deepEqual(options.metrics.map((m) => m.id), ["storage_million_m3"]);
  assert.equal((await fetch(base + "/api/filters?category=invalid")).status, 400);
  const response = await fetch(base + "/export.xlsx?" + day + "&category=irrigation&station=" + encodeURIComponent("Hồ kiểm thử"));
  assert.equal(response.headers.get("X-Rows"), "1");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await response.arrayBuffer());
  assert.deepEqual(wb.getWorksheet("VGTB").getRow(2).values.slice(1), ["Hồ kiểm thử", "Dung tích hồ", "triệu m³", 0, "01", "Hồ thủy lợi"]);
});

test("denied HTTP feed leaves all groups intact", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  const feeds = JSON.parse(fs.readFileSync(path.join(fixtures, "feeds.json"), "utf8"));
  feeds.kttv.file = path.join(fixtures, "observations.json");
  delete feeds.reservoir.file;
  feeds.reservoir.url = "https://example.invalid/read";
  const file = path.join(ctx.tmpDir, "feeds.json");
  fs.writeFileSync(file, JSON.stringify(feeds));
  t.mock.method(require("../../node/config"), "VGTB_CONFIG", () => file, { getter: true });
  await assert.rejects(collect(ctx.conn, { fetchJson: async (_url, options) => {
    assert.equal(options.redirect, "manual");
    return new Response(null, { status: 403 });
  } }), /HTTP 403/);
  assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM stations").n, 0);
});

test("HTTPS feed correction updates the same reading", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  const { irrigation } = JSON.parse(fs.readFileSync(path.join(fixtures, "feeds.json")));
  delete irrigation.file;
  irrigation.url = "https://example.invalid/authorized-feed";
  const file = path.join(ctx.tmpDir, "feeds.json");
  fs.writeFileSync(file, JSON.stringify({ irrigation }));
  t.mock.method(require("../../node/config"), "VGTB_CONFIG", () => file, { getter: true });
  const payload = JSON.parse(fs.readFileSync(path.join(fixtures, "observations.json")));
  const opts = { fetchJson: async () => Response.json(payload) };
  assert.equal(await collect(ctx.conn, opts), 1);
  payload.samples.irrigation[0].volume = 2.25;
  assert.equal(await collect(ctx.conn, opts), 1);
  assert.equal(await collect(ctx.conn, opts), 0);
  assert.deepEqual(ctx.conn.all("SELECT value FROM readings"), [{ value: 2.25 }]);
});

test("native matrices preserve catalog-only lakes and exclude forecasts and future samples", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  t.mock.method(require("../../node/config"), "VGTB_CONFIG", () => path.join(fixtures, "native-api.json"), { getter: true });
  assert.equal(await collect(ctx.conn), 7);
  assert.equal(await collect(ctx.conn), 0);
  const dormant = ctx.conn.get("SELECT last_epoch FROM vgtb_catalog WHERE uuid='I3'");
  assert.equal(dormant.last_epoch, null);
  assert.equal(ctx.conn.get("SELECT district FROM vgtb_catalog WHERE uuid='I2'").district, "District");
  const gauge = ctx.conn.all("SELECT value FROM readings r JOIN vgtb_catalog s ON r.station_id=s.id WHERE s.category='kttv'");
  assert.deepEqual(gauge, [{value: -0.25}]);
  assert.deepEqual(ctx.conn.all("SELECT value FROM readings WHERE metric='water_level_m' ORDER BY value"),
    [{value: -0.25}, {value: 10}, {value: 97}, {value: 98}]);
  assert.equal(ctx.conn.get("SELECT value_text FROM readings WHERE value=10").value_text, "Xu thế: Lên");
  assert.equal(ctx.conn.get("SELECT value FROM readings WHERE metric='turbine_flow_m3s'").value, 0);
  assert.equal(ctx.conn.get("SELECT value FROM readings WHERE metric='downstream_flow_m3s'").value, null);
});
