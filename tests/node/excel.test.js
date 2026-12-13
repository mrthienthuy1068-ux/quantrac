"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ExcelJS = require("exceljs");

const db = require("../../node/db");
const excel = require("../../node/excel");
const exportDaily = require("../../node/export-daily");
const { createTempContext } = require("./helpers");

function addReadings(conn, source, station, observations, { city = null, lat = null, lng = null } = {}) {
  conn.run(
    "INSERT INTO stations (source, station, city, lat, lng) VALUES (?, ?, ?, ?, ?)",
    source,
    station,
    city,
    lat,
    lng
  );
  db.upsertReadings(
    conn,
    observations.map(([ts, metric, value, note]) => ({
      source,
      station,
      ts,
      metric,
      value,
      value_text: note,
    }))
  );
}

async function readWorkbook(filePath) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(filePath);
  return wb;
}

function sheetValues(wb, title, maxCol = null) {
  const ws = wb.getWorksheet(title);
  const rows = [];
  const totalCols = maxCol || ws.columnCount;
  ws.eachRow({ includeEmpty: true }, (row) => {
    const out = [];
    for (let c = 1; c <= totalCols; c++) {
      const val = row.getCell(c).value;
      out.push(val === undefined ? null : val);
    }
    rows.push(out);
  });
  return rows;
}

test("workbook and row filters match raw observations", async () => {
  const ctx = createTempContext();
  try {
    addReadings(
      ctx.conn,
      "vrain",
      "Điểm %_ A",
      [
        ["2026-12-05 23:00", "rain_mm", 9, null],
        ["2026-12-06 00:00", "rain_mm", 0, "Không mưa"],
        ["2026-12-06 00:00", "rain_counter_mm", 5, null],
        ["2026-12-07 00:00", "rain_mm", 6, null],
      ],
      { city: "Đắk Lắk", lat: 12.6, lng: 108.1 }
    );
    addReadings(ctx.conn, "vrain", "Điểm 12 A", [["2026-12-06 01:00", "rain_mm", 1, null]], { city: "Đắk Lắk" });
    addReadings(ctx.conn, "vrain", "Điểm %_ B", [["2026-12-06 02:00", "rain_mm", 2, null]], { city: "Đắk Nông" });
    addReadings(ctx.conn, "buonkuop", "Điểm %_ C", [["2026-12-06 03:00", "rain_mm", 3, null]], { city: "Đắk Lắk" });

    const filters = { city: "Đắk Lắk", metric: "rain_mm" };
    const rows = [...excel.fetchRows(ctx.conn, ["vrain"], "2026-12-06", "2026-12-06", "%_", filters)];
    assert.deepEqual(
      rows.map((r) => [r.station, r.ts, r.metric, r.value]),
      [["Điểm %_ A", "2026-12-06 00:00", "rain_mm", 0]]
    );

    const outPath = path.join(ctx.tmpDir, "filtered.xlsx");
    const { path: filePath, counts } = await excel.buildWorkbook(
      ["vrain"],
      "2026-12-06",
      "2026-12-06",
      "%_",
      outPath,
      filters
    );
    assert.deepEqual(counts, { vrain: 1 });
    const wb = await readWorkbook(filePath);
    assert.deepEqual(sheetValues(wb, "Vrain"), [
      ["Trạm", "Chỉ số", "Đơn vị", "2026-12-06 00:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ"],
      ["Điểm %_ A", "Lượng mưa trong giờ", "mm", 0, "Đắk Lắk", 12.6, 108.1],
    ]);
    const info = sheetValues(wb, "ThongTin");
    assert.ok(info.some((r) => r[0] === "Lọc tỉnh / thành" && r[1] === "Đắk Lắk"));
    assert.ok(info.some((r) => r[0] === "Lọc chỉ số" && r[1] === "rain_mm"));
  } finally {
    ctx.cleanup();
  }
});

test("kttv export preserves quarter hours nulls and zero", async () => {
  const ctx = createTempContext();
  try {
    addReadings(ctx.conn, "buonkuop", "TTV Ea H’leo", [
      ["2026-12-06 08:00", "water_level_m", null, null],
      ["2026-12-06 08:15", "water_level_m", 0, null],
      ["2026-12-06 08:45", "water_level_m", 4.2, null],
    ]);
    addReadings(ctx.conn, "buonkuop", "Hồ Buôn Kuốp", [["2026-12-06 08:30", "water_level_m", 7, null]]);

    const { path: filePath, counts } = await excel.buildWorkbook(
      ["buonkuop"],
      null,
      null,
      null,
      path.join(ctx.tmpDir, "quarter-hours.xlsx")
    );
    assert.deepEqual(counts, { buonkuop: 4 });
    const wb = await readWorkbook(filePath);
    assert.deepEqual(sheetValues(wb, "BuonKuop", 7), [
      ["Trạm", "Chỉ số", "Đơn vị", "2026-12-06 08:00", "2026-12-06 08:15", "2026-12-06 08:30", "2026-12-06 08:45"],
      ["Hồ Buôn Kuốp", "Mực nước", "m", null, null, 7, null],
      ["TTV Ea H’leo", "Mực nước", "m", null, 0, null, 4.2],
    ]);
  } finally {
    ctx.cleanup();
  }
});

test("vrain sheet splits timestamps and keeps identity and coordinates", async () => {
  const ctx = createTempContext();
  try {
    addReadings(
      ctx.conn,
      "vrain",
      "Đèo cao",
      [
        ["2026-12-06 07:00", "rain_mm", 1, null],
        ["2026-12-06 08:00", "rain_mm", null, "Thiếu mốc"],
        ["2026-12-06 09:00", "rain_mm", 3, null],
      ],
      { city: "Đà Nẵng", lat: 16, lng: 108 }
    );
    addReadings(ctx.conn, "vrain", "An Lão", [["2026-12-06 08:00", "rain_mm", 0, null]], {
      city: "Đà Nẵng",
      lat: 16.1,
      lng: 108.1,
    });
    addReadings(ctx.conn, "vrain", "Hồ Kẻ Gỗ", [["2026-12-06 09:00", "rain_mm", 4, null]], { city: "Hà Tĩnh" });

    const { path: filePath, counts } = await excel.buildWorkbook(
      null,
      null,
      null,
      null,
      path.join(ctx.tmpDir, "split.xlsx"),
      { maxColumns: 8 }
    );
    const wb = await readWorkbook(filePath);
    assert.deepEqual(
      wb.worksheets.map((s) => s.name),
      ["Vrain", "Vrain_2", "BuonKuop", "ThongTin"]
    );
    assert.deepEqual(counts, { vrain: 5, buonkuop: 0 });
    const first = sheetValues(wb, "Vrain");
    const second = sheetValues(wb, "Vrain_2");
    assert.deepEqual(
      first.slice(1).map((r) => r[0]),
      ["An Lão", "Đèo cao", "Hồ Kẻ Gỗ"]
    );
    assert.deepEqual(first[0].slice(3), ["2026-12-06 07:00", "2026-12-06 08:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ"]);
    assert.deepEqual(first[2].slice(3), [1, "Thiếu mốc", "Đà Nẵng", 16, 108]);
    assert.deepEqual(second[0].slice(3), ["2026-12-06 09:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ"]);
    assert.deepEqual(second[2], ["Đèo cao", "Lượng mưa trong giờ", "mm", 3, "Đà Nẵng", 16, 108]);
    assert.ok([...first, ...second].every((r) => r.length <= 8));
  } finally {
    ctx.cleanup();
  }
});

test("external text remains literal excel cells", async () => {
  const ctx = createTempContext();
  try {
    addReadings(ctx.conn, "vrain", "=1+2", [["2026-12-06 11:00", "=5+6", null, "=3+4"]], { city: "#N/A" });
    const { path: filePath } = await excel.buildWorkbook(
      ["vrain"],
      null,
      null,
      "=1+2",
      path.join(ctx.tmpDir, "literal.xlsx")
    );
    const wb = await readWorkbook(filePath);
    const row = wb.getWorksheet("Vrain").getRow(2);
    assert.deepEqual(
      [1, 2, 4, 5].map((i) => [row.getCell(i).value, row.getCell(i).type]),
      [
        ["=1+2", ExcelJS.ValueType.String],
        ["=5+6", ExcelJS.ValueType.String],
        ["=3+4", ExcelJS.ValueType.String],
        ["#N/A", ExcelJS.ValueType.String],
      ]
    );
    const b5 = wb.getWorksheet("ThongTin").getCell("B5");
    assert.equal(b5.value, "=1+2");
    assert.equal(b5.type, ExcelJS.ValueType.String);
  } finally {
    ctx.cleanup();
  }
});

test("simultaneous exports are independent and use Vietnam time", async () => {
  const ctx = createTempContext();
  try {
    const nearMidnight = new Date("2026-12-06T18:05:00Z"); // 2026-12-07 01:05:00+07:00
    addReadings(ctx.conn, "vrain", "Trạm mưa", [["2026-12-06 08:00", "rain_mm", 0, null]]);
    addReadings(ctx.conn, "buonkuop", "TTV An", [["2026-12-06 08:15", "water_level_m", 2, null]]);

    const [first, second] = await Promise.all([
      excel.buildWorkbook(["vrain"], null, null, null, null, { now: nearMidnight }),
      excel.buildWorkbook(["buonkuop"], null, null, null, null, { now: nearMidnight }),
    ]);

    assert.notEqual(first.path, second.path);
    const wb1 = await readWorkbook(first.path);
    const wb2 = await readWorkbook(second.path);
    assert.equal(sheetValues(wb1, "Vrain")[1][3], 0);
    assert.equal(sheetValues(wb2, "BuonKuop")[1].at(-1), 2);
    assert.deepEqual(sheetValues(wb1, "ThongTin")[1].slice(0, 2), ["Xuất lúc", "2026-12-07 01:05:00"]);
    assert.ok(path.basename(first.path).startsWith("quantrac_20261207_010500_"));
  } finally {
    ctx.cleanup();
  }
});

test("export metadata describes hourly rain and counter separately", async () => {
  const ctx = createTempContext();
  try {
    const { path: filePath } = await excel.buildWorkbook(null, null, null, null, path.join(ctx.tmpDir, "meta.xlsx"));
    const wb = await readWorkbook(filePath);
    const notes = new Map(sheetValues(wb, "ThongTin").filter((r) => r.length >= 3).map((r) => [r[0], r[2]]));
    assert.ok(String(notes.get("rain_mm") || "").toLowerCase().includes("chênh lệch"));
    assert.ok(String(notes.get("rain_counter_mm") || "").toLowerCase().includes("cộng dồn"));
  } finally {
    ctx.cleanup();
  }
});

test("daily export defaults to yesterday in Vietnam", async () => {
  const ctx = createTempContext();
  try {
    const nearMidnight = new Date("2026-12-06T18:05:00Z"); // 2026-12-07 01:05:00 VN -> yesterday 2026-12-06
    addReadings(ctx.conn, "vrain", "Trạm mưa", [
      ["2026-12-05 23:00", "rain_mm", 9, null],
      ["2026-12-06 23:00", "rain_mm", 0, null],
      ["2026-12-07 00:00", "rain_mm", 5, null],
    ]);

    await exportDaily.main({ argv: [], now: nearMidnight });

    const files = fs.readdirSync(path.join(ctx.tmpDir, "excel")).filter((n) => n.endsWith(".xlsx"));
    assert.deepEqual(files, ["quantrac_2026-12-06.xlsx"]);
    const wb = await readWorkbook(path.join(ctx.tmpDir, "excel", "quantrac_2026-12-06.xlsx"));
    assert.equal(sheetValues(wb, "Vrain")[0][3], "2026-12-06 23:00");
  } finally {
    ctx.cleanup();
  }
});
