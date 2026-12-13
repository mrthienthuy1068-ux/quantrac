"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const db = require("../../node/db");
const { createTempContext } = require("./helpers");

test("unsupported legacy schema is not deleted on initDb", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "quantrac-legacy-"));
  const legacyPath = path.join(tmpDir, "legacy.db");
  try {
    const rawConn = db.connect(legacyPath);
    rawConn.exec("CREATE TABLE readings(id INTEGER PRIMARY KEY, value REAL)");
    rawConn.exec("CREATE TABLE stations(id INTEGER PRIMARY KEY, station TEXT)");
    rawConn.run("INSERT INTO readings(value) VALUES(42)");
    rawConn.close();

    assert.throws(() => db.initDb({ dbPath: legacyPath }), /schema/);

    const verifyConn = db.connect(legacyPath);
    assert.equal(verifyConn.get("SELECT value FROM readings").value, 42);
    verifyConn.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("reinitializing preserves existing observations", () => {
  const ctx = createTempContext();
  try {
    db.upsertReadings(ctx.conn, [
      {
        source: "vrain",
        station: "A",
        ts: "2026-12-07 08:00",
        metric: "rain_mm",
        value: 5,
        value_text: "rain",
      },
    ]);
    db.initDb({ dbPath: path.join(ctx.tmpDir, "quantrac.db") });
    assert.equal(ctx.conn.get("SELECT value FROM readings").value, 5);
  } finally {
    ctx.cleanup();
  }
});
