"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const config = require("../../node/config");
const db = require("../../node/db");

function createTempContext(prefix = "quantrac-node-test-") {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const prevDataDir = config.DATA_DIR;
  config.DATA_DIR = tmpDir;
  db.initDb();
  const conn = db.connect();

  return {
    tmpDir,
    conn,
    cleanup() {
      try {
        conn.close();
      } catch {
        // Ignore close error
      }
      config.DATA_DIR = prevDataDir === path.join(config.BASE_DIR, "data") ? undefined : prevDataDir;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

module.exports = {
  createTempContext,
};
