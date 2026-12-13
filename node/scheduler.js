"use strict";
const cron = require("node-cron");

const config = require("./config");
const { connect } = require("./db");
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

  async function triggerCollect(reason = "cron") {
    if (collectRunning) {
      console.warn(`[scheduler] Bỏ qua lượt thu thập (${reason}) vì lượt trước vẫn đang chạy.`);
      return null;
    }
    collectRunning = true;
    try {
      return await runCollect({ doPrune: config.RETENTION_DAYS > 0, dbPath });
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

  const onStart = config.COLLECT_ON_START;
  if (onStart === "true" || (onStart === "if-empty" && !hasAnyReadings(dbPath))) {
    setImmediate(() => void triggerCollect("startup"));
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
  startScheduler,
};
