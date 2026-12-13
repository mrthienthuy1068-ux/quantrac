"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("../../node/config");
const db = require("../../node/db");
const vrain = require("../../node/collectors/vrain");
const { toEpoch } = require("../../node/util");
const { createTempContext } = require("./helpers");

function vnDate(isoLocal) {
  return new Date(`${isoLocal}:00+07:00`);
}

test("hourlyRain unit cases", () => {
  const now = vnDate("2026-11-16T08:05");
  const rain = vrain.hourlyRain({ "Hoa Trung": 10 }, { "Hoa Trung": 5 }, now)[0];
  assert.equal(rain.station, "Hoa Trung");
  assert.equal(rain.ts, "2026-11-16 08:00");
  assert.equal(rain.metric, "rain_mm");
  assert.equal(rain.value, 5);
  assert.equal(rain.value_text, "Mưa");

  const first = vrain.hourlyRain({ "Hoa Trung": 10 }, {}, now)[0];
  assert.equal(first.value, null);
  assert.equal(first.value_text, "Không đủ số liệu trước đó");

  const reset = vrain.hourlyRain({ "Hoa Trung": 1 }, { "Hoa Trung": 10 }, now)[0];
  assert.equal(reset.value, null);
  assert.ok(reset.value_text.includes("đặt lại"));
  assert.ok(reset.value_text.includes("bỏ qua"));

  const missingPrev = vrain.hourlyRain({ "Hoa Trung": 2 }, { Other: 1 }, now)[0];
  assert.equal(missingPrev.value, null);
  assert.equal(missingPrev.value_text, "Không đủ số liệu trước đó");
});

test("intervalMeasurement unit cases", () => {
  let [value, note, updateBaseline] = vrain.intervalMeasurement(18, 10, 2);
  assert.equal(value, null);
  assert.ok(note.includes("Bỏ qua"));
  assert.equal(updateBaseline, true);

  [value, note, updateBaseline] = vrain.intervalMeasurement(23, 18, 1);
  assert.equal(value, 5);
  assert.equal(note, "Mưa");
  assert.equal(updateBaseline, true);

  [value, note, updateBaseline] = vrain.intervalMeasurement(13, 10, 0);
  assert.equal(value, 3);
  assert.equal(note, "Mưa");
  assert.equal(updateBaseline, false);
});

async function runCapture(ctx, stamp, amount) {
  const payload = [{ sn: "Tram A", d: amount, lt: 12, lg: 108 }];
  await vrain.collect(ctx.conn, {
    now: vnDate(stamp),
    fetchJson: async () => payload,
    refreshMetaFn: async () => 0,
    provinceFilter: [],
  });
  return ctx.conn.get("SELECT value, value_text FROM readings WHERE metric='rain_mm' ORDER BY ts DESC LIMIT 1");
}

test("repeat same hour preserves total", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    assert.equal((await runCapture(ctx, "2026-12-07T08:05", 10)).value, 5);
    assert.equal((await runCapture(ctx, "2026-12-07T08:06", 10)).value, 5);
    assert.equal((await runCapture(ctx, "2026-12-07T08:30", 13)).value, 8);
    assert.equal((await runCapture(ctx, "2026-12-07T09:05", 16)).value, 3);
  } finally {
    ctx.cleanup();
  }
});

test("initial hour remains unknown on repeat", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    assert.equal((await runCapture(ctx, "2026-12-07T07:30", 8)).value, null);
    assert.equal((await runCapture(ctx, "2026-12-07T08:05", 12)).value, 4);
  } finally {
    ctx.cleanup();
  }
});

test("gap remains unknown on repeat then recovers", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    assert.equal((await runCapture(ctx, "2026-12-07T09:05", 15)).value, null);
    assert.equal((await runCapture(ctx, "2026-12-07T09:30", 18)).value, null);
    assert.equal((await runCapture(ctx, "2026-12-07T10:05", 20)).value, 2);
  } finally {
    ctx.cleanup();
  }
});

test("counter reset invalidates whole interval", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    await runCapture(ctx, "2026-12-07T08:05", 10);
    assert.equal((await runCapture(ctx, "2026-12-07T08:30", 1)).value, null);
    assert.equal((await runCapture(ctx, "2026-12-07T08:40", 3)).value, null);
    assert.equal((await runCapture(ctx, "2026-12-07T09:05", 6)).value, 3);
  } finally {
    ctx.cleanup();
  }
});

test("out of order snapshot does not replace newer counter", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    await runCapture(ctx, "2026-12-07T08:05", 10);
    await runCapture(ctx, "2026-12-07T07:30", 7);
    assert.equal(ctx.conn.get("SELECT counter FROM vrain_counters").counter, 10);
  } finally {
    ctx.cleanup();
  }
});

test("new database province filter initializes metadata", async () => {
  const ctx = createTempContext();
  try {
    await vrain.collect(ctx.conn, {
      now: vnDate("2026-12-07T07:05"),
      provinceFilter: ["Dak Lak"],
      fetchJson: async () => [
        { sn: "Tram A", d: 5 },
        { sn: "Tram B", d: 8 },
      ],
      refreshMetaFn: async (conn) => {
        db.upsertStations(conn, [
          {
            source: "vrain",
            station: "Tram A",
            city: "Dak Lak",
            lat: null,
            lng: null,
            address: null,
            uuid: null,
            extra: null,
            updated_at: null,
          },
        ]);
        return 1;
      },
    });
    assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM vrain_counters").n, 1);
  } finally {
    ctx.cleanup();
  }
});

test("nonfinite and null counters are rejected", async () => {
  const ctx = createTempContext();
  try {
    await assert.rejects(() => runCapture(ctx, "2026-12-07T07:05", Infinity));
    await assert.rejects(() => runCapture(ctx, "2026-12-07T07:05", null));
    assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM readings").n, 0);
  } finally {
    ctx.cleanup();
  }
});

for (const [legacyBaseline, latest, savedRain, current, expected] of [
  [10, 13, 3, 14, 9],
  [1, 9, 8, 10, null],
]) {
  test(`upgrade uses previous hour raw counter (baseline=${legacyBaseline}, expected=${expected})`, async () => {
    const ctx = createTempContext();
    try {
      db.upsertReadings(ctx.conn, [
        { source: "vrain", station: "Tram A", ts: "2026-12-07 07:00", metric: "rain_counter_mm", value: 5, value_text: null },
        { source: "vrain", station: "Tram A", ts: "2026-12-07 08:00", metric: "rain_counter_mm", value: latest, value_text: null },
        { source: "vrain", station: "Tram A", ts: "2026-12-07 08:00", metric: "rain_mm", value: savedRain, value_text: "Mưa" },
      ]);
      const sid = ctx.conn.get("SELECT id FROM stations WHERE station='Tram A'").id;
      ctx.conn.run("INSERT INTO vrain_counters VALUES(?,?,?)", sid, latest, toEpoch("2026-12-07 08:30"));
      ctx.conn.run("INSERT INTO vrain_hour_baselines VALUES(?,?,?)", sid, toEpoch("2026-12-07 08:00"), legacyBaseline);

      assert.equal((await runCapture(ctx, "2026-12-07T08:45", current)).value, expected);
      assert.equal((await runCapture(ctx, "2026-12-07T09:05", current + 2)).value, 2);
    } finally {
      ctx.cleanup();
    }
  });
}

test("partial metadata refresh retries missing province next run", async () => {
  const ctx = createTempContext();
  try {
    let missing = true;
    const fetchJson = async (url) => {
      if (url === config.VRAIN_ALL_URL) return [{ sn: "Tram A", d: 5 }];
      if (url === config.VRAIN_SUMMARY_URL) return [{ cityId: "a" }, { cityId: "b" }];
      if (url === config.VRAIN_CITY_URL.replace("{city_id}", "a")) {
        if (missing) throw new Error("temporary source failure");
        return [{ station: { name: "Tram A", city: { name: "Dak Lak" } } }];
      }
      return [{ station: { name: "Tram B", city: { name: "Gia Lai" } } }];
    };

    await assert.rejects(() =>
      vrain.collect(ctx.conn, {
        now: vnDate("2026-12-07T07:05"),
        provinceFilter: ["Dak Lak"],
        fetchJson,
      })
    );
    missing = false;
    await vrain.collect(ctx.conn, {
      now: vnDate("2026-12-07T08:05"),
      provinceFilter: ["Dak Lak"],
      fetchJson,
    });
    assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM vrain_counters").n, 1);
  } finally {
    ctx.cleanup();
  }
});

test("failed reading write rolls back counter and interval", async () => {
  const ctx = createTempContext();
  try {
    await runCapture(ctx, "2026-12-07T07:05", 5);
    const before = ctx.conn.all("SELECT * FROM vrain_interval_state");

    await assert.rejects(() =>
      vrain.collect(ctx.conn, {
        now: vnDate("2026-12-07T08:05"),
        fetchJson: async () => [{ sn: "Tram A", d: 10, lt: 12, lg: 108 }],
        refreshMetaFn: async () => 0,
        provinceFilter: [],
        upsertReadingsFn: (...args) => {
          db.upsertReadings(...args);
          throw new Error("disk write failed");
        },
      })
    );

    assert.equal(ctx.conn.get("SELECT counter FROM vrain_counters").counter, 5);
    assert.deepEqual(ctx.conn.all("SELECT * FROM vrain_interval_state"), before);
    assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM readings WHERE value=10").n, 0);

    assert.equal((await runCapture(ctx, "2026-12-07T08:05", 10)).value, 5);
  } finally {
    ctx.cleanup();
  }
});
