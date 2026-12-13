"use strict";

const config = require("./node/config");
const { initDb } = require("./node/db");
const { createApp } = require("./node/web");
const { startScheduler } = require("./node/scheduler");

function main() {
  config.ensureDataDirs();
  initDb();

  const app = createApp();
  const host = config.WEB_HOST;
  const port = config.WEB_PORT;

  const server = app.listen(port, host, () => {
    console.log(
      `Quan trac Node.js listening on http://${host}:${port} (TZ=${config.TZ}, DB=${config.DB_PATH})`
    );
  });

  const scheduler = startScheduler();

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    scheduler.stop();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  return { server, scheduler, app };
}

if (require.main === module) {
  main();
}

module.exports = { main };
