"use strict";
const path = require("node:path");

const config = require("./config");
const { buildWorkbook } = require("./excel");
const { yesterdayLocal } = require("./util");

async function main({ argv = process.argv.slice(2), now = new Date() } = {}) {
  config.ensureDataDirs();
  const day = argv[0] || yesterdayLocal(now);
  const out = path.join(config.EXCEL_DIR, `quantrac_${day}.xlsx`);
  const { path: outPath, counts } = await buildWorkbook(null, day, day, null, out, { now });
  console.log(`${day}: ${outPath}`, counts);
  return { day, path: outPath, counts };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { main };
