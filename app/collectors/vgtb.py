"""Read an operator-configured VGTB JSON feed or export, using its verified column mapping."""
import json
import math
import re
from datetime import datetime
from pathlib import Path

import httpx

from .. import config
from ..db import now_utc_iso, set_station_profiles, upsert_readings, upsert_stations
from ..metrics import CATEGORIES, METRIC_UNITS
from ..util import TZINFO
from . import vgtb_api


def _records(spec, directory):
    if bool(spec.get("file")) == bool(spec.get("url")):
        raise ValueError("Mỗi nhóm VGTB cần một file hoặc một URL")
    if spec.get("file"):
        payload = json.loads((directory / spec["file"]).read_text(encoding="utf-8-sig"))
    else:
        url = httpx.URL(spec["url"])
        headers = vgtb_api.request_headers(url, bearer=spec.get("bearer") is True)
        try:
            response = httpx.get(url, headers=headers, timeout=30, follow_redirects=False)
        except httpx.RequestError:
            raise ValueError("Không kết nối được API VGTB") from None
        if response.status_code != 200:
            raise ValueError(f"API VGTB trả về HTTP {response.status_code}")
        try:
            payload = response.json()
        except ValueError:
            raise ValueError("API VGTB không trả về JSON. Kiểm tra quyền đọc và URL.") from None
    if spec.get("records"):
        for key in spec["records"].split("."):
            payload = payload.get(key) if isinstance(payload, dict) else None
    if not isinstance(payload, list):
        raise ValueError("Không tìm thấy danh sách bản ghi VGTB tại đường dẫn đã cấu hình")
    return payload


def _timestamp(raw):
    if not isinstance(raw, str) or not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.0+)?)?(Z|[+-]\d{2}:\d{2})?", raw
    ):
        raise ValueError("Thời điểm đo phải dùng ngày giờ ISO, độ chính xác đến giây")
    dt = datetime.fromisoformat(raw)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=TZINFO)
    if dt.astimezone(TZINFO).year < 1970:
        raise ValueError("Thời điểm đo nằm ngoài phạm vi hỗ trợ")
    return int(dt.timestamp())


def _value(raw):
    if raw is None:
        return None
    if isinstance(raw, str) and re.fullmatch(r"[+-]?\d+(?:[.,]\d+)?", raw.strip()):
        raw = float(raw.strip().replace(",", "."))
    if type(raw) not in (float, int) or not math.isfinite(raw):
        raise ValueError("Giá trị đo phải là số hữu hạn hoặc null")
    return raw


def collect(conn, run_id=None):
    if not config.VGTB_CONFIG:
        raise ValueError("Đặt VGTB_USERNAME và VGTB_PASSWORD để đăng nhập VGTB, hoặc dùng VGTB_TOKEN hay tệp VGTB_CONFIG")
    if config.VGTB_CONFIG == "api":
        return vgtb_api.import_snapshot(conn, vgtb_api.download(conn, _timestamp), run_id, _timestamp)
    path = Path(config.VGTB_CONFIG)
    feeds = json.loads(path.read_text(encoding="utf-8-sig"))
    if isinstance(feeds, dict) and feeds.get("format") == vgtb_api.FORMAT:
        return vgtb_api.import_snapshot(conn, feeds, run_id, _timestamp)
    if not isinstance(feeds, dict) or not feeds or feeds.keys() - CATEGORIES.keys():
        raise ValueError("Cấu hình VGTB cần ít nhất một nhóm kttv, reservoir hoặc irrigation")

    stations, profiles, readings = {}, {}, {}
    collected = now_utc_iso()
    for category, spec in feeds.items():
        fields, metrics = spec["fields"], spec["metrics"]
        required = [fields[key] for key in ("id", "name", "time")]
        if not isinstance(metrics, dict) or not metrics or metrics.keys() - METRIC_UNITS.keys():
            raise ValueError(f"Ánh xạ chỉ tiêu VGTB không hợp lệ ({category})")
        for index, item in enumerate(_records(spec, path.parent), 1):
            try:
                code, name, raw_time = (item[key] for key in required)
                if type(code) not in (str, int) or not str(code).strip() or not isinstance(name, str) or not name.strip():
                    raise ValueError("Thiếu mã hoặc tên trạm / hồ")
                code, name = str(code).strip(), name.strip()
                station = f"{category}/{code}"
                ts = _timestamp(raw_time)
                city = item.get(fields.get("city"))
                if city is not None and not isinstance(city, str):
                    raise ValueError("Địa phương phải là chuỗi")
                stations[station] = dict(source="vgtb", station=station, lat=None, lng=None, city=city,
                                         address=None, uuid=code, extra=None, updated_at=collected)
                profiles[station] = (category, name, "vgtb", station)
                if not any(column in item for column in metrics.values()):
                    raise ValueError("Thiếu cột chỉ tiêu đã cấu hình")
                for metric, column in metrics.items():
                    if column not in item:
                        continue
                    key, value = (station, ts, metric), _value(item[column])
                    if key in readings and readings[key]["value"] != value:
                        raise ValueError("Hai giá trị khác nhau cho cùng một phép đo")
                    readings[key] = dict(source="vgtb", station=station, ts=ts, metric=metric,
                                         value=value, value_text=None)
            except (KeyError, TypeError, ValueError, OverflowError) as exc:
                raise ValueError(f"VGTB {category}, bản ghi {index}: {exc}") from None
    with conn:
        upsert_stations(conn, list(stations.values()), commit=False)
        set_station_profiles(conn, profiles.values())
        return upsert_readings(conn, list(readings.values()), run_id=run_id, commit=False)
