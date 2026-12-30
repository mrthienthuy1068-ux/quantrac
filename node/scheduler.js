"use strict";
const cron = require("node-cron");

const config = require("./config");
const { connect, nowUtcIso } = require("./db");
const collect = require("./collect");
const exportDaily = require("./export-daily");

function hasAnyReadings(dbPath = config.DB_PATH) {
  const conn = connect(dbPath);
  try {
    return Boolean(conn.get("SELECT 1 AS hit FROM readings LIMIT 1"));
  } finally {
    conn.close();
  }
}

function cleanupInterruptedRuns(dbPath = config.DB_PATH) {
  const conn = connect(dbPath);
  try {
    const info = conn.run(
      "UPDATE runs SET status='error', finished_at=?, message=? WHERE status='running'",
      nowUtcIso(),
      "Tiến trình khởi động lại trước khi hoàn tất lượt thu thập"
    );
    return info.changes;
  } catch {
    return 0;
  } finally {
    conn.close();
  }
}

function missingOrFailedSources(dbPath = config.DB_PATH) {
  const conn = connect(dbPath);
  try {
    const configured = Object.keys(collect.SOURCES).filter(
      (s) => s !== "vgtb" || config.VGTB_CONFIG
    );
    const out = [];
    for (const source of configured) {
      const hasReading = Boolean(
        conn.get(
          "SELECT 1 AS hit FROM readings r JOIN stations s ON s.id=r.station_id WHERE s.source=? LIMIT 1",
          source
        )
      );
      const lastRun = conn.get(
        "SELECT status FROM runs WHERE source=? ORDER BY id DESC LIMIT 1",
        source
      );
      if (!hasReading || lastRun?.status === "error") {
        out.push(source);
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    conn.close();
  }
}

function startScheduler({
  runCollect = collect.run,
  runExport = exportDaily.main,
  dbPath = config.DB_PATH,
} = {}) {
  if (!config.SCHEDULER_ENABLED) {
    return {
      tasks: [],
      stop() {},
    };
  }

  let collectRunning = false;
  let exportRunning = false;

  async function triggerCollect(reason = "cron", sources = null) {
    if (collectRunning) {
      console.warn(`[scheduler] Bỏ qua lượt thu thập (${reason}) vì lượt trước vẫn đang chạy.`);
      return null;
    }
    collectRunning = true;
    try {
      return await runCollect({ sources, doPrune: config.RETENTION_DAYS > 0, dbPath });
    } catch (err) {
      console.error(`[scheduler] Lỗi thu thập (${reason}):`, err);
      return null;
    } finally {
      collectRunning = false;
    }
  }

  async function triggerExport(reason = "cron") {
    if (exportRunning) {
      console.warn(`[scheduler] Bỏ qua lượt xuất Excel (${reason}) vì lượt trước vẫn đang chạy.`);
      return null;
    }
    exportRunning = true;
    try {
      return await runExport();
    } catch (err) {
      console.error(`[scheduler] Lỗi xuất Excel (${reason}):`, err);
      return null;
    } finally {
      exportRunning = false;
    }
  }

  const tasks = [];

  if (!cron.validate(config.COLLECT_CRON)) {
    throw new Error(`QUANTRAC_COLLECT_CRON không hợp lệ: ${config.COLLECT_CRON}`);
  }
  tasks.push(
    cron.schedule(config.COLLECT_CRON, () => void triggerCollect("cron"), {
      timezone: config.TZ,
    })
  );

  if (config.DAILY_EXPORT_ENABLED) {
    if (!cron.validate(config.EXPORT_CRON)) {
      throw new Error(`QUANTRAC_EXPORT_CRON không hợp lệ: ${config.EXPORT_CRON}`);
    }
    tasks.push(
      cron.schedule(config.EXPORT_CRON, () => void triggerExport("cron"), {
        timezone: config.TZ,
      })
    );
  }

  cleanupInterruptedRuns(dbPath);

  const onStart = config.COLLECT_ON_START;
  if (onStart === "true") {
    setImmediate(() => void triggerCollect("startup"));
  } else if (onStart === "if-empty") {
    if (!hasAnyReadings(dbPath)) {
      setImmediate(() => void triggerCollect("startup"));
    } else {
      const retrySources = missingOrFailedSources(dbPath);
      if (retrySources.length > 0) {
        setImmediate(() => void triggerCollect("startup-recovery", retrySources));
      }
    }
  }

  return {
    tasks,
    triggerCollect,
    triggerExport,
    stop() {
      for (const task of tasks) {
        task.stop();
      }
    },
  };
}

module.exports = {
  hasAnyReadings,
  cleanupInterruptedRuns,
  missingOrFailedSources,
  startScheduler,
};
