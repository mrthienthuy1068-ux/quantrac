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

function isolateVgtbSettings(t) {
  for (const key of ["VGTB_CONFIG", "VGTB_USERNAME", "VGTB_PASSWORD", "VGTB_TOKEN"]) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("VGTB is enabled by default and an explicit empty setting disables it", (t) => {
  isolateVgtbSettings(t);
  const config = require("../../node/config");
  assert.equal(config.VGTB_CONFIG, "api");
  process.env.VGTB_CONFIG = "";
  assert.equal(config.VGTB_CONFIG, "");
});

test("the native API reads all three groups without signing in when the data is available", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  isolateVgtbSettings(t);
  const catalog = { items: [], total: 0 };
  const routes = new Map([
    ["/api/v1/kttv/matrix", { time_headers: ["00:00"], rows: [
      { station_id: "A", name: "Gauge A", values: { "00:00": 0 } },
    ] }],
    ["/api/v1/reservoirs", catalog],
    ["/api/v1/reservoirs/observations/matrix", []],
    ["/api/v1/irrigation-reservoirs", catalog],
    ["/api/v1/irrigation-reservoirs/observations/matrix", []],
  ]);
  async function readAll(changed, authorization) {
    const paths = [];
    async function fetchJson(url, options) {
      paths.push(url.pathname);
      assert.equal(url.origin, "https://vgtb.thientaivietnam.com");
      assert.equal(options.method ?? "GET", "GET");
      assert.equal(options.redirect, "manual");
      assert.equal(options.headers.Authorization, authorization);
      return Response.json(routes.get(url.pathname));
    }
    assert.equal(await collect(ctx.conn, { fetchJson }), changed);
    assert.deepEqual(paths, [...routes.keys()]);
  }
  await readAll(1);
  process.env.VGTB_USERNAME = "test-account";
  process.env.VGTB_PASSWORD = "unused-password";
  await readAll(0);
  process.env.VGTB_TOKEN = "test-token";
  await readAll(0, "Bearer test-token");
});

test("the native API rejects missing measurements but an offline catalog is allowed", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  isolateVgtbSettings(t);
  const snapshot = JSON.parse(fs.readFileSync(path.join(fixtures, "native-api.json")));
  for (const category of ["reservoir", "irrigation"]) {
    snapshot[category].matrix = [];
    snapshot[category].history = [];
  }
  snapshot.kttv.rows[0].values["08:00"] = null;
  t.mock.method(require("../../node/collectors/vgtb-api"), "download", async () => snapshot);
  await assert.rejects(collect(ctx.conn), /VGTB không trả về số đo hợp lệ/);
  assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM stations").n, 0);

  snapshot.kttv.rows = [];
  process.env.VGTB_CONFIG = path.join(ctx.tmpDir, "catalog.json");
  fs.writeFileSync(process.env.VGTB_CONFIG, JSON.stringify(snapshot));
  assert.equal(await collect(ctx.conn), 0);
  assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM stations").n, 3);
});

test("missing credentials, rejected tokens and other read errors do not trigger login", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  isolateVgtbSettings(t);
  async function checkFailure(status) {
    const methods = [];
    const fetchJson = async (url, options) => {
      methods.push(options.method ?? "GET");
      return new Response(null, { status, headers: { Location: "https://example.invalid/" } });
    };
    await assert.rejects(collect(ctx.conn, { fetchJson }), new RegExp("HTTP " + status));
    assert.deepEqual(methods, ["GET"]);
  }
  await checkFailure(401);
  process.env.VGTB_USERNAME = "test-account";
  process.env.VGTB_PASSWORD = "unused-password";
  for (const status of [403, 503, 307]) await checkFailure(status);
  process.env.VGTB_TOKEN = "expired-test-token";
  await checkFailure(401);
});

test("the native API retries the challenged GET and reuses the token", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  isolateVgtbSettings(t);
  process.env.VGTB_USERNAME = "test+viewer";
  process.env.VGTB_PASSWORD = " demo&pass=+ ";
  const requests = [];
  async function fetchJson(url, options) {
    const request = new Request(url, options);
    requests.push(request);
    assert.equal(url.origin, "https://vgtb.thientaivietnam.com");
    assert.equal(request.redirect, "manual");
    if (request.method === "POST") {
      assert.equal(url.pathname, "/api/v1/login/access-token");
      assert.equal(url.search, "");
      assert.equal(request.headers.get("Authorization"), null);
      assert.match(request.headers.get("Content-Type"), /^application\/x-www-form-urlencoded/);
      assert.deepEqual(Object.fromEntries(new URLSearchParams(await request.text())), {
        grant_type: "password", username: "test+viewer", password: " demo&pass=+ ",
      });
      return Response.json({ access_token: "session-test-token" });
    }
    assert.equal(request.body, null);
    if (requests.length === 1) {
      assert.equal(request.headers.get("Authorization"), null);
      return new Response(null, { status: 401 });
    }
    assert.equal(request.headers.get("Authorization"), "Bearer session-test-token");
    if (url.pathname.endsWith("/kttv/matrix")) {
      return Response.json({ time_headers: ["00:00"], rows: [{ station_id: "A", name: "Gauge A", values: { "00:00": 1.5 } }] });
    }
    return Response.json(url.pathname.endsWith("/observations/matrix") ? [] : { total: 0, items: [] });
  }
  assert.equal(await collect(ctx.conn, { fetchJson }), 1);
  assert.deepEqual(requests.map((r) => r.method), ["GET", "POST", "GET", "GET", "GET", "GET", "GET"]);
  assert.equal(requests[0].url, requests[2].url);
  assert.equal(ctx.conn.get("SELECT value FROM readings").value, 1.5);
});

test("failed authentication stops collection without repeated login or exposing credentials", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  isolateVgtbSettings(t);
  process.env.VGTB_USERNAME = "test-account";
  process.env.VGTB_PASSWORD = "private test password";
  for (const [status, body, message, methods] of [
    [403, { detail: "private response" }, /HTTP 403/, ["GET", "POST"]],
    [307, {}, /HTTP 307/, ["GET", "POST"]],
    [200, { access_token: "invalid\ntoken" }, /token hợp lệ/, ["GET", "POST"]],
    [200, { access_token: "rejected-token" }, /HTTP 401/, ["GET", "POST", "GET"]],
  ]) {
    const requests = [];
    const fetchJson = async (url, options) => {
      requests.push(options.method ?? "GET");
      assert.ok(requests.length <= methods.length);
      assert.equal(options.redirect, "manual");
      if (options.method !== "POST") return new Response(null, { status: 401 });
      assert.equal(url.href, "https://vgtb.thientaivietnam.com/api/v1/login/access-token");
      return Response.json(body, { status, headers: { Location: "https://example.invalid/" } });
    };
    await assert.rejects(collect(ctx.conn, { fetchJson }), (error) => {
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /private/);
      return true;
    });
    assert.deepEqual(requests, methods);
  }
  assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM stations").n, 0);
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
  payload.samples.irrigation[0].volume = null;
  await assert.rejects(collect(ctx.conn, opts), /VGTB không trả về số đo hợp lệ/);
  payload.samples.irrigation = [];
  await assert.rejects(collect(ctx.conn, opts), /VGTB không trả về số đo hợp lệ/);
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
