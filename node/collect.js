"use strict";

const config = require("./config");
const { notifySource } = require("./alerts");
const { connect, initDb, logRun, nowUtcIso, prune } = require("./db");
const vrain = require("./collectors/vrain");
const buonkuop = require("./collectors/buonkuop");
const vgtb = require("./collectors/vgtb");

const SOURCES = {
  vrain: (conn, opts) => vrain.collect(conn, opts),
  buonkuop: (conn, opts) => buonkuop.collect(conn, opts),
  vgtb: (conn, opts) => vgtb.collect(conn, opts),
};

async function run({
  sources = null,
  doPrune = false,
  collectors = SOURCES,
  dbPath = config.DB_PATH,
} = {}) {
  initDb({ dbPath });
  const conn = connect(dbPath);
  const results = [];
  const selected = sources?.length ? sources : Object.keys(collectors).filter((s) => s !== "vgtb" || config.VGTB_CONFIG);
  try {
    for (const name of selected) {
      const collector = collectors[name];
      if (!collector) {
        throw new Error(`Nguồn không hợp lệ: ${name}`);
      }
      const started = nowUtcIso();
      const runId = logRun(conn, name, "running", 0, "", started, null);
      let rows = 0;
      let status = "ok";
      let msg = "";
      try {
        rows = await collector(conn, { runId });
        msg = `${rows} dòng thay đổi`;
      } catch (err) {
        rows = 0;
        status = "error";
        msg = `${err?.name || "Error"}: ${err?.message || err}`;
        console.error(err);
      }
      const finished = nowUtcIso();
      conn.run(
        "UPDATE runs SET finished_at=?, status=?, rows=?, message=? WHERE id=?",
        finished,
        status,
        rows,
        msg.slice(0, 2000),
        runId
      );
      results.push([name, status, rows, msg]);
      console.log(`[${finished}] ${name}: ${status} - ${msg}`);
      await notifySource(conn, name);
    }
    if (doPrune && config.RETENTION_DAYS > 0) {
      const deleted = prune(conn, config.RETENTION_DAYS);
      console.log(`prune: xoá ${deleted} dòng cũ hơn ${config.RETENTION_DAYS} ngày`);
    }
  } finally {
    conn.close();
  }
  return results;
}

function parseCliArgs(argv) {
  const sources = [];
  let doPrune = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--prune") {
      doPrune = true;
    } else if (arg === "--source") {
      const next = argv[++i];
      if (!next || !Object.hasOwn(SOURCES, next)) {
        throw new Error(`Giá trị --source không hợp lệ: ${next || ""}`);
      }
      sources.push(next);
    } else if (arg.startsWith("--source=")) {
      const val = arg.slice("--source=".length);
      if (!Object.hasOwn(SOURCES, val)) {
        throw new Error(`Giá trị --source không hợp lệ: ${val}`);
      }
      sources.push(val);
    } else if (arg === "-h" || arg === "--help") {
      console.log("Cách dùng: node node/collect.js [--source vrain|buonkuop|vgtb] [--prune]");
      process.exit(0);
    } else {
      throw new Error(`Tham số không hợp lệ: ${arg}`);
    }
  }
  return { sources, doPrune };
}

if (require.main === module) {
  (async () => {
    try {
      const { sources, doPrune } = parseCliArgs(process.argv.slice(2));
      const res = await run({ sources, doPrune });
      process.exit(res.every((r) => r[1] === "ok") ? 0 : 1);
    } catch (err) {
      console.error(err?.message || err);
      process.exit(2);
    }
  })();
}

module.exports = {
  SOURCES,
  run,
};
