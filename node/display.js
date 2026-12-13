"use strict";

function sortKey(text) {
  return String(text || "")
    .replace(/Đ/g, "D")
    .replace(/đ/g, "d")
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .toLowerCase();
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortRowsByProvince(rows) {
  return [...rows].sort((a, b) => {
    const srcA = a.source === "vrain" ? 0 : 1;
    const srcB = b.source === "vrain" ? 0 : 1;
    if (srcA !== srcB) return srcA - srcB;
    return (
      cmp(sortKey(a.city), sortKey(b.city)) ||
      cmp(sortKey(a.station), sortKey(b.station)) ||
      cmp(sortKey(a.metric), sortKey(b.metric)) ||
      cmp(a.ts || "", b.ts || "")
    );
  });
}

function hourlyDisplayRows(rows) {
  const ordered = [...rows].sort(
    (a, b) => cmp(a.ts, b.ts) || cmp(a.station, b.station) || cmp(a.metric, b.metric)
  );
  const result = [];
  const kttv = new Map();
  for (const row of ordered) {
    const isKttv =
      row.source === "buonkuop" && String(row.station || "").toLowerCase().startsWith("ttv ");
    if (!isKttv) {
      result.push(row);
      continue;
    }
    if (String(row.ts || "").slice(14, 16) !== "00") {
      continue;
    }
    const hour = row.ts.slice(0, 13) + ":00";
    const key = JSON.stringify([row.source, row.station, row.metric, hour]);
    kttv.set(key, { ...row, ts: hour });
  }
  for (const row of kttv.values()) {
    result.push(row);
  }
  return result.sort(
    (a, b) =>
      cmp(a.ts, b.ts) || cmp(a.source, b.source) || cmp(a.station, b.station) || cmp(a.metric, b.metric)
  );
}

module.exports = {
  sortKey,
  sortRowsByProvince,
  hourlyDisplayRows,
};
