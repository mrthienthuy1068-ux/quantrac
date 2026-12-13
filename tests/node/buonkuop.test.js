"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const buonkuop = require("../../node/collectors/buonkuop");
const { createTempContext } = require("./helpers");

function vnDate(isoLocal) {
  return new Date(`${isoLocal}:00+07:00`);
}

test("parseTs handles spaces around colon and station rows", () => {
  const now = vnDate("2026-11-16T20:40");
  assert.equal(buonkuop.parseTs("16 / 11 20 : 30", now).ts, "2026-11-16 20:30");
  assert.equal(buonkuop.parseTs("16 / 11 19 : 45", now).ts, "2026-11-16 19:45");
});

test("ktvv station tables are identified as observation gauges", () => {
  assert.equal(buonkuop.COLUMNS["Mực nước (m)"][0], "water_level_m");
});

test("collect parses reservoir, TTV KTTV quarter-hour, and pump tables", async () => {
  const html = `
    <div class="card">
      <h5 class="card-title">BUÔN KUỐP</h5>
      <table>
        <tr><th>Thời gian</th><th>MNH</th><th>LLV</th><th>LLXT</th></tr>
        <tr><td>07 / 12 08 : 00</td><td>410,5</td><td>120</td><td>-</td></tr>
      </table>
    </div>
    <div class="card">
      <h5 class="card-title">TTV Bản Đôn</h5>
      <table>
        <tr><th>Thời gian</th><th>Mực nước (m)</th></tr>
        <tr><td>07 / 12 08 : 00</td><td>172,3</td></tr>
        <tr><td>07 / 12 08 : 15</td><td>172,4</td></tr>
      </table>
    </div>
    <div class="card">
      <h5 class="card-title">Trạm bơm</h5>
      <table>
        <tr><th>Ký hiệu</th><th>Tên trạm</th><th>Mực nước</th><th>Sân/đường</th></tr>
        <tr><td>TB1</td><td>Bơm Krông Ana</td><td>420,1</td><td>421,0</td></tr>
      </table>
    </div>
  `;
  const ctx = createTempContext();
  try {
    const changed = await buonkuop.collect(ctx.conn, {
      now: vnDate("2026-12-07T08:15"),
      fetchText: async () => html,
    });
    assert.equal(changed, 5);
    const rows = ctx.conn.all(
      "SELECT s.station, r.metric, r.value, r.value_text FROM readings r JOIN stations s ON s.id=r.station_id ORDER BY s.station, r.ts, r.metric"
    );
    assert.equal(rows.length, 5);
    assert.ok(rows.some((r) => r.station === "BUÔN KUỐP" && r.metric === "water_level_m" && r.value === 410.5));
    assert.ok(rows.some((r) => r.station === "TTV Bản Đôn" && r.value === 172.4));
    assert.ok(rows.some((r) => r.station === "Bơm Krông Ana" && r.value === 420.1 && r.value_text.includes("421,0")));
  } finally {
    ctx.cleanup();
  }
});
