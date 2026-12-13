"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const { hourlyDisplayRows, sortRowsByProvince } = require("../../node/display");
const { timestampHeader } = require("../../node/excel");
const { dateRange, dayBounds, fmtTs, toEpoch } = require("../../node/util");

test("ktvv uses exact hour observation not latest quarter hour", () => {
  const rows = [
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:00", value: 100.1 },
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:15", value: 100.2 },
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:30", value: 100.3 },
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:45", value: 100.4 },
  ];
  const result = hourlyDisplayRows(rows);
  assert.equal(result.length, 1);
  assert.equal(result[0].ts, "2026-11-16 10:00");
  assert.equal(result[0].value, 100.1);
});

test("non-ktvv hourly measurements are not aggregated", () => {
  const rows = [
    { source: "buonkuop", station: "BUÔN KUỐP", metric: "Mực nước", ts: "2026-11-16 10:00", value: 410.1 },
    { source: "buonkuop", station: "BUÔN KUỐP", metric: "Mực nước", ts: "2026-11-16 10:15", value: 410.2 },
  ];
  assert.deepEqual(hourlyDisplayRows(rows), rows);
});

test("ktvv hour without exact hour observation is omitted", () => {
  const rows = [
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:15", value: 100.2 },
    { source: "buonkuop", station: "TTV A", metric: "Mực nước", ts: "2026-11-16 10:45", value: 100.4 },
  ];
  assert.deepEqual(hourlyDisplayRows(rows), []);
});

test("vrain groups by city then station name with Vietnamese sorting", () => {
  const rows = [
    { source: "vrain", city: "Đà Nẵng", station: "Zeta", ts: "2026-11-16 10:00", metric: "rain_mm" },
    { source: "vrain", city: "Hà Nội", station: "Zulu", ts: "2026-11-16 10:00", metric: "rain_mm" },
    { source: "vrain", city: "Đà Nẵng", station: "Alpha", ts: "2026-11-16 10:00", metric: "rain_mm" },
  ];
  const result = sortRowsByProvince(rows);
  assert.deepEqual(
    result.map((r) => [r.city, r.station]),
    [
      ["Đà Nẵng", "Alpha"],
      ["Đà Nẵng", "Zeta"],
      ["Hà Nội", "Zulu"],
    ]
  );
});

test("timestamp columns show actual timestamps not index labels", () => {
  const times = ["2026-11-15 18:00", "2026-11-16 00:00", "2026-11-16 01:00"];
  const headers = timestampHeader(times);
  assert.deepEqual(headers, times);
  assert.ok(headers.every((label) => !label.startsWith("i")));
});

test("util validates dates, handles Vietnam UTC+7 and 9999-12-31", () => {
  const epoch = toEpoch("2026-12-07 08:00");
  assert.equal(fmtTs(epoch), "2026-12-07 08:00");

  assert.deepEqual(dateRange("2026-12-01", "2026-12-31"), ["2026-12-01", "2026-12-31"]);
  assert.deepEqual(dateRange("9999-12-31", "9999-12-31"), ["9999-12-31", "9999-12-31"]);
  const [lo, hi] = dayBounds("9999-12-31", "9999-12-31");
  assert.equal(fmtTs(lo), "9999-12-31 00:00");
  assert.equal(fmtTs(hi), "9999-12-31 23:59");

  assert.throws(() => dateRange("2026-02-30", "2026-02-30"));
  assert.throws(() => dateRange("0100-05-01", "0100-05-01"));
  assert.throws(() => dateRange("2026-12-08", "2026-12-07"));
  assert.throws(() => dateRange("2026-01-01", "2026-02-01"));
});
