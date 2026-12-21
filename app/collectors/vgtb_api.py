"""Read the Vu Gia – Thu Bồn monitoring API."""
import json
import logging
import math
import os
import re
from pathlib import Path
from urllib.parse import quote

import httpx

from ..db import now_utc_iso, set_station_profiles, upsert_readings, upsert_stations
from ..util import date_range, now_local

APP = Path(__file__).resolve().parents[1]
API = json.loads((APP / "vgtb-api.json").read_text(encoding="utf-8"))
BASE_URL = httpx.URL(API["base"])
FORMAT = "vgtb-api-v1"
LOG = logging.getLogger(__name__)


class _AccessDenied(ValueError):
    """Do not retry a rejected login or token on another VGTB endpoint."""


def _kttv_catalog(read):
    stations = {}
    total = None
    while total is None or len(stations) < total:
        page = read(API["kttv_stations"], {"limit": 500, "offset": len(stations)})
        if total is None and isinstance(page, dict):
            total = page.get("total")
        if (type(total) is not int or not isinstance(page, dict) or page.get("total") != total
                or not isinstance(page.get("items"), list) or not page["items"]
                or len(stations) + len(page["items"]) > total):
            raise ValueError("Danh mục trạm KTTV chưa đầy đủ")
        for item in page["items"]:
            code = item.get("station_id") if isinstance(item, dict) else None
            if (type(code) not in (str, int) or not str(code).strip() or str(code) in stations
                    or not isinstance(item.get("name"), str) or not item["name"].strip()):
                raise ValueError("Danh mục trạm KTTV không hợp lệ")
            stations[str(code)] = item
    return stations


def request_headers(url, *, bearer=False):
    if url.scheme != "https" or not url.host or url.userinfo:
        raise ValueError("URL VGTB cần dùng HTTPS và không chứa thông tin đăng nhập")
    headers = {"Accept": "application/json"}
    token = os.environ.get("VGTB_TOKEN", "").strip()
    if bearer and not token:
        raise ValueError("Thiếu VGTB_TOKEN cho nguồn đã cấu hình")
    if token and (url.netloc == BASE_URL.netloc or bearer):
        headers["Authorization"] = "Bearer " + token
    return headers


def _login(client):
    login_url = BASE_URL.join(API["login"])
    if login_url.scheme != BASE_URL.scheme or login_url.netloc != BASE_URL.netloc or login_url.userinfo:
        raise _AccessDenied("Địa chỉ đăng nhập phải thuộc máy chủ VGTB")
    username = os.environ.get("VGTB_USERNAME", "").strip()
    password = os.environ.get("VGTB_PASSWORD")
    if not username or not password:
        raise _AccessDenied("VGTB yêu cầu xác thực (HTTP 401). Đặt VGTB_USERNAME và VGTB_PASSWORD hoặc VGTB_TOKEN.")
    try:
        response = client.post(login_url, data={"grant_type": "password", "username": username, "password": password})
    except httpx.RequestError:
        raise _AccessDenied("Không kết nối được máy chủ đăng nhập VGTB") from None
    if response.status_code != 200:
        raise _AccessDenied(f"Đăng nhập VGTB trả về HTTP {response.status_code}")
    try:
        payload = response.json()
    except ValueError:
        raise _AccessDenied("Phản hồi đăng nhập VGTB không phải JSON") from None
    token = payload.get("access_token") if isinstance(payload, dict) else None
    if (not isinstance(token, str) or not re.fullmatch(r"[!-~]+", token)
            or str(payload.get("token_type", "bearer")).lower() != "bearer"):
        raise _AccessDenied("Phản hồi đăng nhập VGTB thiếu Bearer token hợp lệ")
    return token


def download(conn, timestamp):
    day = now_local().date().isoformat()
    with httpx.Client(base_url=BASE_URL, timeout=30, follow_redirects=False, headers=request_headers(BASE_URL)) as client:
        def read(path, params=None):
            try:
                response = client.get(path, params=params)
                if response.status_code == 401 and "Authorization" not in client.headers:
                    client.headers["Authorization"] = "Bearer " + _login(client)
                    response = client.get(path, params=params)
            except httpx.RequestError:
                raise ValueError("Không kết nối được API VGTB") from None
            if response.status_code != 200:
                error = _AccessDenied if response.status_code in (401, 403) else ValueError
                raise error(f"VGTB {path} trả về HTTP {response.status_code}")
            return response.json()

        data = {"format": FORMAT, "day": day,
                "kttv": read(API["kttv"], {"from_date": day, "to_date": day, "frequency": "1h"})}
        try:
            gauges = _kttv_catalog(read)
        except _AccessDenied:
            raise
        except ValueError:
            LOG.warning("Không tải được danh mục trạm KTTV, dùng thông tin trạm trong ma trận.")
        else:
            # Save names even if there are no observations or a later reservoir request fails.
            sites = json.dumps({"kttv": {"rows": list(gauges.values())}}, ensure_ascii=False, allow_nan=False)
            stations, profiles, _ = _sites(conn, sites, now_utc_iso())
            save_observations(conn, stations, profiles, {}, None, live=False)
            data["synced_kttv_ids"] = list(gauges)
        for group, path in API["collections"].items():
            catalog, matrix = read(path), read(path + "/observations/matrix")
            history = []
            for lake in matrix:
                if lake["recorded_date"] != day:
                    continue
                last = conn.execute("""SELECT MAX(ts) FROM readings WHERE station_id=(
                    SELECT id FROM stations WHERE source='vgtb' AND station=?)""",
                    (f"{group}/{lake['lake_code']}",)).fetchone()[0]
                if last is not None and timestamp(lake["recorded_at"]) - last <= 3600:
                    continue
                detail = read(path + "/" + quote(str(lake["reservoir_id"]), safe="") + "/observations", {"date": day})
                if not isinstance(detail["items"], list) or len(detail["items"]) != detail["total"]:
                    raise ValueError("Chuỗi quan trắc hồ chưa đầy đủ")
                history.extend(detail["items"])
            data[group] = {"catalog": catalog, "matrix": matrix, "history": history}
    data["captured_at"] = now_utc_iso()
    return data


def _sites(conn, payload, captured_at, catalog_ids=()):
    sites_sql = (APP / "vgtb_sites.sql").read_text(encoding="utf-8")
    stations, profiles, site_keys = {}, [], {}
    for s in conn.execute(sites_sql, (payload,)):
        station = f"{s['category']}/{s['code']}"
        remote = (s["category"], str(s["remote_id"]))
        if station in stations or remote in site_keys:
            raise ValueError("Danh mục VGTB trùng mã trạm / hồ trong cùng nhóm")
        site_keys[remote] = station
        if s["category"] == "kttv" and str(s["code"]) in catalog_ids:
            continue
        if not all(s[k] is not None and str(s[k]).strip() for k in ("code", "remote_id", "name")):
            raise ValueError("Danh mục VGTB thiếu mã hoặc tên trạm / hồ")
        stations[station] = dict(source="vgtb", station=station, uuid=str(s["code"]), lat=None, lng=None,
                                 address=None, city=s["city"], extra=s["extra"], updated_at=captured_at)
        profiles.append((s["category"], s["name"], "vgtb", station))
    return stations, profiles, site_keys


def import_snapshot(conn, data, run_id, timestamp, *, live=False):
    day = data.get("day")
    if not day or date_range(day, day)[0] != day:
        raise ValueError("Thiếu ngày truy vấn ma trận KTTV")
    cutoff = timestamp(data["captured_at"])
    if not isinstance(data["kttv"].get("rows"), list) or not isinstance(data["kttv"].get("time_headers"), list):
        raise ValueError("Sai cấu trúc ma trận KTTV")
    for group in API["collections"]:
        feed = data[group]
        catalog = feed["catalog"]
        if (not isinstance(catalog["items"], list) or len(catalog["items"]) != catalog["total"]
                or not isinstance(feed["matrix"], list) or not isinstance(feed.get("history", []), list)):
            raise ValueError(f"Danh mục hoặc ma trận VGTB chưa đầy đủ ({group})")
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False)
    catalog_ids = set(data.get("synced_kttv_ids", [])) if live else set()
    stations, profiles, site_keys = _sites(conn, payload, data["captured_at"], catalog_ids)
    samples_sql = (APP / "vgtb_samples.sql").read_text(encoding="utf-8")
    readings = {}
    for r in conn.execute(samples_sql, (payload, json.dumps(API["metrics"]))):
        ts = timestamp(r["ts"])
        if ts > cutoff:
            continue
        station = site_keys.get((r["category"], str(r["remote_id"])))
        if not station or r["kind"] not in ("integer", "real", "null") or (r["value"] is not None and not math.isfinite(r["value"])):
            raise ValueError(f"Giá trị hoặc mã trạm / hồ VGTB không hợp lệ ({r['category']})")
        key = (station, ts, r["metric"])
        readings[key] = dict(source="vgtb", station=station, ts=ts, metric=r["metric"],
                             value=r["value"], value_text=r["note"])
    return save_observations(conn, stations, profiles, readings, run_id, live=live)


def save_observations(conn, stations, profiles, readings, run_id, *, live):
    if live and not any(row["value"] is not None for row in readings.values()):
        raise ValueError("Nguồn VGTB không trả về số đo hợp lệ")
    with conn:
        upsert_stations(conn, list(stations.values()), commit=False)
        set_station_profiles(conn, profiles)
        return upsert_readings(conn, list(readings.values()), run_id=run_id, commit=False)
