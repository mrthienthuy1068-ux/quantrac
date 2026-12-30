"use strict";
const fs = require("node:fs");
const path = require("node:path");

const BASE_DIR = path.resolve(__dirname, "..");
const DEFAULT_BUONKUOP_URL = "https://buonkuop.vn:2016/pclb/quantrac.aspx";
const DEFAULT_BUONKUOP_BACKUP_PROXY_FILE = path.join(BASE_DIR, "app", "buonkuop-proxies-backup.json");
const DEFAULT_BUONKUOP_PROXY_FILE = path.join(BASE_DIR, "app", "buonkuop-proxies.json");
const envFile = path.join(BASE_DIR, ".env");
if (typeof process.loadEnvFile === "function" && fs.existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const overrides = {
  DATA_DIR: undefined,
  DB_PATH: undefined,
  EXCEL_DIR: undefined,
  EXPORT_DIR: undefined,
  VRAIN_PROVINCE_FILTER: undefined,
  BUONKUOP_URL: undefined,
  BUONKUOP_PROXY: undefined,
  BUONKUOP_PROXY_FILE: undefined,
  BUONKUOP_PROXY_AUTO_REFRESH: undefined,
  WEB_HOST: undefined,
  WEB_PORT: undefined,
  WEB_USER: undefined,
  WEB_PASS: undefined,
  RETENTION_DAYS: undefined,
};

function parseBool(value, defaultValue) {
  if (value === undefined || value === null || value === "") return defaultValue;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off"].includes(text)) return false;
  return defaultValue;
}

const config = {
  BASE_DIR,
  TZ: "Asia/Ho_Chi_Minh",
  HTTP_UA:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",

  VRAIN_ALL_URL: "https://data.vrain.vn/public/current/all.json",
  VRAIN_SUMMARY_URL: "https://data.vrain.vn/public/current/summary.json",
  VRAIN_CITY_URL: "https://data.vrain.vn/public/current/{city_id}.json",
  VRAIN_REFERER: "https://www.vrain.vn/",

  get BUONKUOP_URL() {
    if (overrides.BUONKUOP_URL !== undefined) return overrides.BUONKUOP_URL;
    return process.env.BUONKUOP_URL?.trim() || DEFAULT_BUONKUOP_URL;
  },
  set BUONKUOP_URL(value) {
    overrides.BUONKUOP_URL = value;
  },

  get BUONKUOP_PROXY() {
    if (overrides.BUONKUOP_PROXY !== undefined) return overrides.BUONKUOP_PROXY;
    return String(process.env.BUONKUOP_PROXY || "")
      .split(/[,\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  },
  set BUONKUOP_PROXY(value) {
    overrides.BUONKUOP_PROXY = value;
  },

  get BUONKUOP_PROXY_FILE() {
    if (overrides.BUONKUOP_PROXY_FILE !== undefined) return overrides.BUONKUOP_PROXY_FILE;
    if (process.env.BUONKUOP_PROXY_FILE !== undefined) {
      const val = String(process.env.BUONKUOP_PROXY_FILE).trim();
      if (!val || /^(off|none|false|0)$/i.test(val)) return "";
      return val
        .split(/[,\n]+/)
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => path.resolve(BASE_DIR, x))
        .join(",");
    }
    return [DEFAULT_BUONKUOP_BACKUP_PROXY_FILE, DEFAULT_BUONKUOP_PROXY_FILE]
      .filter((p) => fs.existsSync(p))
      .join(",");
  },
  set BUONKUOP_PROXY_FILE(value) {
    overrides.BUONKUOP_PROXY_FILE = value;
  },

  get BUONKUOP_PROXY_AUTO_REFRESH() {
    if (overrides.BUONKUOP_PROXY_AUTO_REFRESH !== undefined) return overrides.BUONKUOP_PROXY_AUTO_REFRESH;
    return parseBool(process.env.BUONKUOP_PROXY_AUTO_REFRESH, true);
  },
  set BUONKUOP_PROXY_AUTO_REFRESH(value) {
    overrides.BUONKUOP_PROXY_AUTO_REFRESH = value;
  },

  get DATA_DIR() {
    if (overrides.DATA_DIR !== undefined) return overrides.DATA_DIR;
    return path.resolve(process.env.QUANTRAC_DATA || path.join(BASE_DIR, "data"));
  },
  set DATA_DIR(value) {
    overrides.DATA_DIR = value;
  },

  get DB_PATH() {
    if (overrides.DB_PATH !== undefined) return overrides.DB_PATH;
    return path.join(config.DATA_DIR, "quantrac.db");
  },
  set DB_PATH(value) {
    overrides.DB_PATH = value;
  },

  get EXCEL_DIR() {
    if (overrides.EXCEL_DIR !== undefined) return overrides.EXCEL_DIR;
    return path.join(config.DATA_DIR, "excel");
  },
  set EXCEL_DIR(value) {
    overrides.EXCEL_DIR = value;
  },

  get EXPORT_DIR() {
    if (overrides.EXPORT_DIR !== undefined) return overrides.EXPORT_DIR;
    return path.join(config.DATA_DIR, "exports");
  },
  set EXPORT_DIR(value) {
    overrides.EXPORT_DIR = value;
  },

  get VRAIN_PROVINCE_FILTER() {
    if (overrides.VRAIN_PROVINCE_FILTER !== undefined) return overrides.VRAIN_PROVINCE_FILTER;
    return String(process.env.VRAIN_PROVINCE_FILTER || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  },
  set VRAIN_PROVINCE_FILTER(value) {
    overrides.VRAIN_PROVINCE_FILTER = value;
  },

  get VGTB_CONFIG() {
    return process.env.VGTB_CONFIG ?? "api";
  },

  get WEB_HOST() {
    if (overrides.WEB_HOST !== undefined) return overrides.WEB_HOST;
    return process.env.QUANTRAC_HOST || "0.0.0.0";
  },
  set WEB_HOST(value) {
    overrides.WEB_HOST = value;
  },

  get WEB_PORT() {
    if (overrides.WEB_PORT !== undefined) return overrides.WEB_PORT;
    const raw = process.env.SERVER_PORT || process.env.PORT || process.env.QUANTRAC_PORT || "8088";
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 8088;
  },
  set WEB_PORT(value) {
    overrides.WEB_PORT = value;
  },

  get WEB_USER() {
    if (overrides.WEB_USER !== undefined) return overrides.WEB_USER;
    return process.env.QUANTRAC_USER || "";
  },
  set WEB_USER(value) {
    overrides.WEB_USER = value;
  },

  get WEB_PASS() {
    if (overrides.WEB_PASS !== undefined) return overrides.WEB_PASS;
    return process.env.QUANTRAC_PASS || "";
  },
  set WEB_PASS(value) {
    overrides.WEB_PASS = value;
  },

  get RETENTION_DAYS() {
    if (overrides.RETENTION_DAYS !== undefined) return overrides.RETENTION_DAYS;
    const parsed = Number.parseInt(process.env.QUANTRAC_RETENTION_DAYS || "0", 10);
    return Number.isFinite(parsed) ? parsed : 0;
  },
  set RETENTION_DAYS(value) {
    overrides.RETENTION_DAYS = value;
  },

  get SCHEDULER_ENABLED() {
    return parseBool(process.env.QUANTRAC_SCHEDULER, true);
  },

  get COLLECT_CRON() {
    return process.env.QUANTRAC_COLLECT_CRON || "5 * * * *";
  },

  get COLLECT_ON_START() {
    return String(process.env.QUANTRAC_COLLECT_ON_START || "if-empty").trim().toLowerCase();
  },

  get DAILY_EXPORT_ENABLED() {
    return parseBool(process.env.QUANTRAC_DAILY_EXPORT, true);
  },

  get EXPORT_CRON() {
    return process.env.QUANTRAC_EXPORT_CRON || "15 0 * * *";
  },

  ensureDataDirs() {
    for (const dir of [config.DATA_DIR, config.EXCEL_DIR, config.EXPORT_DIR]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  },
};

module.exports = config;
