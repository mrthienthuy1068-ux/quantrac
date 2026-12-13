"use strict";

const VN_OFFSET_MS = 7 * 3600 * 1000;
const DAY_MS = 86_400_000;

function pad2(n) {
  return String(n).padStart(2, "0");
}

function pad4(n) {
  return String(n).padStart(4, "0");
}

function parseIsoDateParts(dateStr) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return null;
  }
  const year = Number(dateStr.slice(0, 4));
  const month = Number(dateStr.slice(5, 7));
  const day = Number(dateStr.slice(8, 10));
  const probe = new Date(Date.UTC(year, month - 1, day));
  probe.setUTCFullYear(year);
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day, utcMidnightMs: probe.getTime() };
}

function toEpoch(tsStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(tsStr || ""));
  if (!m) {
    throw new Error(`Invalid timestamp: ${tsStr}`);
  }
  const [, y, mo, d, hh, mm] = m.map(Number);
  const utc = new Date(Date.UTC(y, mo - 1, d, hh, mm, 0));
  utc.setUTCFullYear(y);
  return Math.floor((utc.getTime() - VN_OFFSET_MS) / 1000);
}

function fmtTs(epoch) {
  const shifted = new Date(Number(epoch) * 1000 + VN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  return `${pad4(year)}-${pad2(month)}-${pad2(day)} ${pad2(hour)}:${pad2(minute)}`;
}

function observationTs(epoch) {
  const seconds = new Date(epoch * 1000).getUTCSeconds();
  return fmtTs(epoch) + (seconds ? ":" + pad2(seconds) : "");
}

function dayBounds(start = null, end = null) {
  let lo = 0;
  if (start) {
    const p = parseIsoDateParts(start);
    if (!p) throw new Error(`Ngày không hợp lệ: ${start}`);
    lo = Math.floor((p.utcMidnightMs - VN_OFFSET_MS) / 1000);
  }
  let hi = 2 ** 40;
  if (end) {
    const p = parseIsoDateParts(end);
    if (!p) throw new Error(`Ngày không hợp lệ: ${end}`);
    const endUtc = new Date(Date.UTC(p.year, p.month - 1, p.day, 23, 59, 59));
    endUtc.setUTCFullYear(p.year);
    hi = Math.floor((endUtc.getTime() - VN_OFFSET_MS) / 1000);
  }
  return [lo, hi];
}

function nowLocalParts(date = new Date()) {
  const shifted = new Date(date.getTime() + VN_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const second = shifted.getUTCSeconds();
  const dateStr = `${pad4(year)}-${pad2(month)}-${pad2(day)}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dateStr,
    hourStr: `${dateStr} ${pad2(hour)}:00`,
    datetimeSpace: `${dateStr} ${pad2(hour)}:${pad2(minute)}:${pad2(second)}`,
    stamp: `${pad4(year)}${pad2(month)}${pad2(day)}_${pad2(hour)}${pad2(minute)}${pad2(second)}`,
    iso: `${dateStr}T${pad2(hour)}:${pad2(minute)}:${pad2(second)}+07:00`,
    epoch: Math.floor(date.getTime() / 1000),
    hourEpoch: Math.floor((Date.UTC(year, month - 1, day, hour, 0, 0) - VN_OFFSET_MS) / 1000),
  };
}

function nowLocalIso(date = new Date()) {
  return nowLocalParts(date).iso;
}

function todayLocal(date = new Date()) {
  return nowLocalParts(date).dateStr;
}

function yesterdayLocal(date = new Date()) {
  return nowLocalParts(new Date(date.getTime() - DAY_MS)).dateStr;
}

function dateRange(start = null, end = null, maxDays = 31, now = new Date()) {
  const today = todayLocal(now);
  const from = start || end || today;
  const to = end || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
    throw new Error("Ngày phải có dạng YYYY-MM-DD");
  }
  const first = parseIsoDateParts(from);
  const last = parseIsoDateParts(to);
  if (!first || !last) {
    throw new Error("Ngày không hợp lệ");
  }
  if (first.year < 1970 || last.year < 1970) {
    throw new Error("Chỉ hỗ trợ dữ liệu từ ngày 1970-01-01");
  }
  if (first.utcMidnightMs > last.utcMidnightMs) {
    throw new Error("Ngày bắt đầu phải trước hoặc bằng ngày kết thúc");
  }
  if (maxDays && Math.round((last.utcMidnightMs - first.utcMidnightMs) / DAY_MS) + 1 > maxDays) {
    throw new Error(`Chọn tối đa ${maxDays} ngày cho mỗi lần xem`);
  }
  return [from, to];
}

function hourStr(date = new Date()) {
  return nowLocalParts(date).hourStr;
}

module.exports = {
  VN_OFFSET_MS,
  toEpoch,
  fmtTs,
  observationTs,
  dayBounds,
  nowLocalParts,
  nowLocalIso,
  todayLocal,
  yesterdayLocal,
  dateRange,
  hourStr,
};
