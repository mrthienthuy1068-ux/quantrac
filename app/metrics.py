"""Nhãn hiển thị dùng chung cho Excel và Web UI."""

SOURCE_LABELS = {
    "vrain": "vrain.vn (mạng đo mưa)",
    "buonkuop": "buonkuop.vn (hồ chứa Srêpôk)",
}

SOURCE_SHEETS = {
    "vrain": "Vrain",
    "buonkuop": "BuonKuop",
}

METRIC_LABELS = {
    "rain_mm": "Lượng mưa trong giờ",
    "rain_counter_mm": "Bộ đếm mưa cộng dồn (nguồn)",
    "water_level_m": "Mực nước",
    "inflow_m3s": "Lưu lượng về",
    "turbine_flow_m3s": "Lưu lượng chạy máy",
    "spill_flow_m3s": "Lưu lượng xả tràn",
    "llmt_m3s": "LLMT",
    "llgs_m3s": "LLGS",
}

METRIC_UNITS = {
    "rain_mm": "mm",
    "rain_counter_mm": "mm",
    "water_level_m": "m",
    "inflow_m3s": "m³/s",
    "turbine_flow_m3s": "m³/s",
    "spill_flow_m3s": "m³/s",
    "llmt_m3s": "m³/s",
    "llgs_m3s": "m³/s",
}

METRIC_ORDER = {k: i for i, k in enumerate(METRIC_LABELS)}


def metric_label(metric):
    return METRIC_LABELS.get(metric, metric)