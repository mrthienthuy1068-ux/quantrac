"""Danh mục nguồn, nhóm quan trắc, chỉ tiêu và đơn vị dùng chung với Node.js."""
import json
from pathlib import Path

_CATALOG = json.loads(Path(__file__).with_name("monitoring.json").read_text(encoding="utf-8"))
CATEGORIES = _CATALOG["categories"]
CAPABILITIES = _CATALOG["capabilities"]
SOURCE_LABELS = {key: item["label"] for key, item in _CATALOG["sources"].items()}
SOURCE_SHEETS = {key: item["sheet"] for key, item in _CATALOG["sources"].items()}
METRIC_LABELS = {key: item[0] for key, item in _CATALOG["metrics"].items()}
METRIC_UNITS = {key: item[1] for key, item in _CATALOG["metrics"].items()}
METRIC_ORDER = {key: index for index, key in enumerate(METRIC_LABELS)}


def metric_label(metric):
    return METRIC_LABELS.get(metric, metric)
