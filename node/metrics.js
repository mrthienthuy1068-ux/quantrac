"use strict";

const { categories: CATEGORIES, capabilities: CAPABILITIES, sources, metrics } = require("../app/monitoring.json");
const SOURCE_LABELS = Object.fromEntries(Object.entries(sources).map(([key, item]) => [key, item.label]));
const SOURCE_SHEETS = Object.fromEntries(Object.entries(sources).map(([key, item]) => [key, item.sheet]));
const METRIC_LABELS = Object.fromEntries(Object.entries(metrics).map(([key, [label]]) => [key, label]));
const METRIC_UNITS = Object.fromEntries(Object.entries(metrics).map(([key, [, unit]]) => [key, unit]));
const METRIC_ORDER = Object.fromEntries(Object.keys(metrics).map((key, i) => [key, i]));

function metricLabel(metric) {
  return METRIC_LABELS[metric] || metric;
}

module.exports = { CATEGORIES, CAPABILITIES, SOURCE_LABELS, SOURCE_SHEETS, METRIC_LABELS, METRIC_UNITS, METRIC_ORDER, metricLabel };
