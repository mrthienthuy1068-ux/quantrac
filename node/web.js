"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const express = require("express");

const config = require("./config");
const { connect } = require("./db");
const { buildWorkbook } = require("./excel");
const { CAPABILITIES, CATEGORIES, METRIC_LABELS, METRIC_UNITS, SOURCE_LABELS } = require("./metrics");
const queries = require("./queries");
const { dateRange, nowLocalIso, observationTs } = require("./util");

const PUBLIC_DIR = path.resolve(__dirname, "..", "app", "static");

class HttpError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) {
    const dummy = Buffer.alloc(bufA.length);
    crypto.timingSafeEqual(bufA, dummy);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function authMiddleware(req, res, next) {
  const expectedUser = config.WEB_USER;
  const expectedPass = config.WEB_PASS;
  if (!expectedUser || !expectedPass) {
    return next();
  }
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("basic ")) {
    const token = header.slice(6).trim();
    const decoded = Buffer.from(token, "base64").toString("utf8");
    const sep = decoded.indexOf(":");
    if (sep >= 0) {
      const user = decoded.slice(0, sep);
      const pass = decoded.slice(sep + 1);
      if (safeEqual(user, expectedUser) && safeEqual(pass, expectedPass)) {
        return next();
      }
    }
  }
  res.set("WWW-Authenticate", "Basic");
  return res.status(401).json({ detail: "Cần đăng nhập" });
}

function parseStringOpt(raw, maxLen = 200) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (Array.isArray(raw)) {
    throw new HttpError(422, "Tham số không hợp lệ");
  }
  const text = String(raw);
  if (text.length > maxLen) {
    throw new HttpError(422, "Tham số quá dài");
  }
  return text;
}

function parseIntParam(raw, defaultValue, { required = false, min = 1, max = Number.MAX_SAFE_INTEGER, name = "param" } = {}) {
  if (raw === undefined || raw === null || raw === "") {
    if (required) {
      throw new HttpError(422, `Thiếu tham số ${name}`);
    }
    return defaultValue;
  }
  if (Array.isArray(raw) || !/^-?\d+$/.test(String(raw).trim())) {
    throw new HttpError(422, `Tham số ${name} phải là số nguyên`);
  }
  const num = Number(String(raw).trim());
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new HttpError(422, `Tham số ${name} ngoài phạm vi hợp lệ`);
  }
  return num;
}

function validSource(source) {
  if (source && !Object.hasOwn(SOURCE_LABELS, source)) {
    throw new HttpError(400, "Nguồn không hợp lệ");
  }
  return source || null;
}

function validMetric(metric) {
  if (metric && !Object.hasOwn(METRIC_LABELS, metric)) {
    throw new HttpError(400, "Chỉ số không hợp lệ");
  }
  return metric || null;
}

function parseCategory(query) {
  const category = parseStringOpt(query.category, 200);
  if (category && !Object.hasOwn(CATEGORIES, category)) throw new HttpError(400, "Nhóm quan trắc không hợp lệ");
  return category;
}

function parseFilters(query) {
  const source = validSource(parseStringOpt(query.source, 200));
  const metric = validMetric(parseStringOpt(query.metric, 200));
  const station = parseStringOpt(query.station, 200);
  const city = parseStringOpt(query.city, 200);
  const rawFrom = parseStringOpt(query.from, 40);
  const rawTo = parseStringOpt(query.to, 40);
  let start;
  let end;
  try {
    [start, end] = dateRange(rawFrom, rawTo);
  } catch (err) {
    throw new HttpError(400, err.message);
  }
  return { start, end, source, city, station, metric, category: parseCategory(query) };
}

function withDb(handler) {
  return async (req, res, next) => {
    let conn;
    try {
      conn = connect();
      conn.begin();
      await handler(req, res, conn);
      if (conn.inTransaction) conn.commit();
    } catch (err) {
      if (conn && conn.inTransaction) {
        try {
          conn.rollback();
        } catch {
          // Ignore rollback error
        }
      }
      next(err);
    } finally {
      if (conn) {
        try {
          conn.close();
        } catch {
          // Ignore close error
        }
      }
    }
  };
}

function createApp({ publicDir = PUBLIC_DIR } = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.set("etag", false);

  app.use("/static", express.static(publicDir, { fallthrough: false }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true, time: nowLocalIso() });
  });

  app.get(
    "/api/summary",
    authMiddleware,
    withDb((_req, res, conn) => {
      res.json(queries.summary(conn));
    })
  );

  app.get(
    "/api/rows",
    authMiddleware,
    withDb((req, res, conn) => {
      const f = parseFilters(req.query);
      const limit = parseIntParam(req.query.limit, 300, { min: 1, max: 50_000, name: "limit" });
      const offset = parseIntParam(req.query.offset, 0, { min: 0, max: Number.MAX_SAFE_INTEGER, name: "offset" });
      res.json(queries.readingPage(conn, f, limit, offset));
    })
  );

  app.get(
    "/api/matrix",
    authMiddleware,
    withDb((req, res, conn) => {
      const f = parseFilters(req.query);
      const page = parseIntParam(req.query.page, 1, { min: 1, max: 10 ** 9, name: "page" });
      const pageSize = parseIntParam(req.query.page_size, 25, { min: 1, max: 100, name: "page_size" });
      const mode = parseStringOpt(req.query.mode, 20) || "history";
      if (!["history", "latest"].includes(mode)) throw new HttpError(422, "Chế độ xem không hợp lệ");
      res.json(queries.matrix(conn, f, page, pageSize, mode === "latest"));
    })
  );

  app.get(
    "/api/series",
    authMiddleware,
    withDb((req, res, conn) => {
      const stationId = parseIntParam(req.query.station_id, null, {
        required: true,
        min: 1,
        max: Number.MAX_SAFE_INTEGER,
        name: "station_id",
      });
      const metric = validMetric(parseStringOpt(req.query.metric, 200)) || "rain_mm";
      const rawFrom = parseStringOpt(req.query.from, 40);
      const rawTo = parseStringOpt(req.query.to, 40);
      let start;
      let end;
      try {
        [start, end] = dateRange(rawFrom, rawTo);
      } catch (err) {
        throw new HttpError(400, err.message);
      }
      const result = queries.series(conn, stationId, metric, start, end);
      if (!result) {
        throw new HttpError(404, "Không tìm thấy trạm");
      }
      res.json(result);
    })
  );

  app.get(
    "/api/stations",
    authMiddleware,
    withDb((req, res, conn) => {
      const source = validSource(parseStringOpt(req.query.source, 200));
      const city = parseStringOpt(req.query.city, 200);
      const q = parseStringOpt(req.query.q, 200);
      const limit = parseIntParam(req.query.limit, 200, { min: 1, max: 500, name: "limit" });

      let sql = "SELECT id,source,station,city,category,uuid FROM monitoring_stations s WHERE 1=1";
      if (source === "vgtb") {
        sql = `SELECT s.id,source,station,city,category,uuid,basin,river,district,bd1,bd2,bd3,normal_level,last_epoch,
                      level.value AS last_level_m,level.ts AS last_level_epoch
               FROM vgtb_catalog s LEFT JOIN readings level ON level.id=(
                 SELECT id FROM readings WHERE station_id=s.id AND metric='water_level_m' AND value IS NOT NULL
                 ORDER BY ts DESC LIMIT 1
               ) WHERE 1=1`;
      }
      const params = [];
      for (const [field, value] of [
        ["source", source],
        ["city", city],
        ["category", parseCategory(req.query)],
      ]) {
        if (value) {
          sql += ` AND ${field}=?`;
          params.push(value);
        }
      }
      if (q) {
        const [clause, search] = queries.stationMatch(q);
        sql += " AND " + clause;
        params.push(...search);
      }
      sql += " ORDER BY source,vi_sort(city),vi_sort(station),station LIMIT ?";
      const items = conn.all(sql, ...params, limit);
      if (source === "vgtb") {
        for (const item of items) {
          item.last_ts = item.last_epoch === null ? null : observationTs(item.last_epoch);
          item.last_level_ts = item.last_level_epoch === null ? null : observationTs(item.last_level_epoch);
          delete item.last_epoch;
          delete item.last_level_epoch;
        }
      }
      res.json(items);
    })
  );

  app.get(
    "/api/filters",
    authMiddleware,
    withDb((req, res, conn) => {
      const source = validSource(parseStringOpt(req.query.source, 200));
      const city = parseStringOpt(req.query.city, 200);
      const category = parseCategory(req.query);
      let where = "1=1";
      const params = [];
      if (source) {
        where += " AND s.source=?";
        params.push(source);
      }
      if (category) {
        where += " AND s.category=?";
        params.push(category);
      }
      const cities = conn
        .all(
          `SELECT DISTINCT s.city FROM monitoring_stations s WHERE ${where} AND s.city IS NOT NULL AND s.city!='' ORDER BY vi_sort(s.city), s.city`,
          ...params
        )
        .map((r) => r.city);

      if (city) {
        where += " AND s.city=?";
        params.push(city);
      }

      const available = Object.keys(SOURCE_LABELS).filter((s) =>
        !category || s === "vgtb" || Object.hasOwn(CAPABILITIES[s], category));
      let activeSources = new Set(source ? [source] : available);
      if (city) {
        activeSources = new Set(
          conn.all(`SELECT DISTINCT s.source FROM monitoring_stations s WHERE ${where}`, ...params).map((r) => r.source)
        );
      }

      const known = new Set();
      for (const s of activeSources) {
        for (const [group, metrics] of Object.entries(CAPABILITIES[s] || {})) {
          if (!category || category === group) metrics.forEach((m) => known.add(m));
        }
      }
      if (activeSources.has("vgtb")) {
        if (category === "kttv") known.add("water_level_m");
        const observed = conn.all(`SELECT DISTINCT r.metric ${queries.JOIN} WHERE s.source='vgtb' AND ${where}`, ...params);
        observed.forEach((r) => known.add(r.metric));
      }
      const ids = Object.keys(METRIC_LABELS).filter((m) => known.has(m));
      res.json({
        cities, sources: available,
        metrics: ids.map((id) => ({ id, label: METRIC_LABELS[id], unit: METRIC_UNITS[id] })),
      });
    })
  );

  app.get(
    "/api/runs",
    authMiddleware,
    withDb((req, res, conn) => {
      const source = validSource(parseStringOpt(req.query.source, 200));
      const status = parseStringOpt(req.query.status, 40);
      if (status && !["ok", "error", "running"].includes(status)) {
        throw new HttpError(400, "Trạng thái không hợp lệ");
      }
      const page = parseIntParam(req.query.page, 1, { min: 1, max: 10 ** 9, name: "page" });
      const pageSize = parseIntParam(req.query.page_size, 20, { min: 1, max: 100, name: "page_size" });

      let where = "1=1";
      const params = [];
      for (const [field, value] of [
        ["source", source],
        ["status", status],
      ]) {
        if (value) {
          where += ` AND ${field}=?`;
          params.push(value);
        }
      }
      const total = conn.get(`SELECT COUNT(*) AS n FROM runs WHERE ${where}`, ...params).n;
      const runs = conn.all(
        `SELECT * FROM runs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        ...params,
        pageSize,
        (page - 1) * pageSize
      );
      res.json({ runs, total, page, page_size: pageSize });
    })
  );

  app.get("/export.xlsx", authMiddleware, async (req, res, next) => {
    let filters;
    try {
      filters = parseFilters(req.query);
    } catch (err) {
      return next(err);
    }

    let filePath;
    let counts;
    try {
      ({ path: filePath, counts } = await buildWorkbook(
        filters.source ? [filters.source] : null,
        filters.start,
        filters.end,
        filters.station,
        null,
        { city: filters.city, metric: filters.metric, category: filters.category }
      ));
    } catch (err) {
      console.error("Excel export failed:", err);
      return res.status(500).json({
        detail: "Không tạo được Excel. Hãy thử khoảng ngày ngắn hơn hoặc thử lại.",
      });
    }

    const totalRows = Object.values(counts).reduce((acc, n) => acc + n, 0);
    const stat = fs.statSync(filePath);
    res.set({
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": `attachment; filename="quantrac_${filters.start}_${filters.end}.xlsx"`,
      "Content-Length": String(stat.size),
      "X-Rows": String(totalRows),
      "Cache-Control": "no-store",
    });

    const stream = fs.createReadStream(filePath);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      fs.unlink(filePath, () => {});
    };

    res.on("finish", cleanup);
    res.on("close", () => {
      stream.destroy();
      cleanup();
    });
    stream.on("error", (err) => {
      cleanup();
      if (!res.headersSent) {
        next(err);
      } else {
        res.destroy(err);
      }
    });
    stream.pipe(res);
  });

  app.get("/", authMiddleware, (_req, res) => {
    res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(publicDir, "index.html"));
  });

  app.use((err, _req, res, _next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ detail: err.detail });
    }
    if (err?.status === 404) {
      return res.status(404).json({ detail: "Không tìm thấy tài nguyên" });
    }
    console.error("Unhandled web error:", err);
    return res.status(500).json({ detail: "Lỗi máy chủ nội bộ" });
  });

  return app;
}

module.exports = {
  PUBLIC_DIR,
  HttpError,
  createApp,
};
