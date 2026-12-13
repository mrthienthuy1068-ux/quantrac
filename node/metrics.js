"use strict";

const SOURCE_LABELS = {
  vrain: "vrain.vn (mạng đo mưa)",
  buonkuop: "buonkuop.vn (hồ chứa Srêpôk)",
};

const SOURCE_SHEETS = {
  vrain: "Vrain",
  buonkuop: "BuonKuop",
};

const METRIC_LABELS = {
  rain_mm: "Lượng mưa trong giờ",
  rain_counter_mm: "Bộ đếm mưa cộng dồn (nguồn)",
  water_level_m: "Mực nước",
  inflow_m3s: "Lưu lượng về",
  turbine_flow_m3s: "Lưu lượng chạy máy",
  spill_flow_m3s: "Lưu lượng xả tràn",
  llmt_m3s: "LLMT",
  llgs_m3s: "LLGS",
};

const METRIC_UNITS = {
  rain_mm: "mm",
  rain_counter_mm: "mm",
  water_level_m: "m",
  inflow_m3s: "m³/s",
  turbine_flow_m3s: "m³/s",
  spill_flow_m3s: "m³/s",
  llmt_m3s: "m³/s",
  llgs_m3s: "m³/s",
};

const METRIC_ORDER = Object.fromEntries(Object.keys(METRIC_LABELS).map((k, i) => [k, i]));

function metricLabel(metric) {
  return METRIC_LABELS[metric] || metric;
}

module.exports = {
  SOURCE_LABELS,
  SOURCE_SHEETS,
  METRIC_LABELS,
  METRIC_UNITS,
  METRIC_ORDER,
  metricLabel,
};
