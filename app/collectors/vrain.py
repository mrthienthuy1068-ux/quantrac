"""Thu thập dữ liệu mưa hiện tại từ mạng trạm vrain.vn.

Nguồn: https://data.vrain.vn/public/current/all.json  (JSON công khai, không cần đăng nhập)
Mỗi phần tử: {"sn": tên trạm, "d": lượng mưa (mm), "l": trạng thái, "lt": vĩ độ, "lg": kinh độ}
API chỉ trả giá trị "hiện tại" nên mỗi giờ ta chụp lại một lần -> tự dựng lịch sử theo giờ.
"""
import logging
import math
import time
from datetime import datetime
from zoneinfo import ZoneInfo

import httpx

from ..config import (
    HTTP_UA,
    TZ,
    VRAIN_ALL_URL,
    VRAIN_CITY_URL,
    VRAIN_PROVINCE_FILTER,
    VRAIN_SUMMARY_URL,
    VRAIN_REFERER,
)
from ..db import now_utc_iso, upsert_readings, upsert_stations

SOURCE = "vrain"


def _get(url, timeout=45, attempts=3):
    last = None
    for i in range(attempts):
        try:
            r = httpx.get(
                url,
                timeout=timeout,
                follow_redirects=True,
                headers={"User-Agent": HTTP_UA, "Referer": VRAIN_REFERER, "Accept": "application/json"},
            )
            r.raise_for_status()
            return r
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2 * (i + 1))
    raise RuntimeError(f"GET {url} thất bại: {last}")


def refresh_meta(conn):
    """Lấy tên tỉnh/địa chỉ trạm theo từng tỉnh (chỉ chạy 1 lần/ngày)."""
    summary = _get(VRAIN_SUMMARY_URL).json()
    meta = {}
    failed = 0
    for item in summary:
        cid = item.get("cityId")
        if not cid:
            continue
        try:
            stations = _get(VRAIN_CITY_URL.format(city_id=cid), timeout=30).json()
        except Exception:  # noqa: BLE001
            failed += 1
            continue
        for s in stations:
            st = s.get("station") or {}
            key = (st.get("name"), round(float(st.get("lat") or 0), 5), round(float(st.get("lng") or 0), 5))
            meta[key] = {
                "city": ((st.get("city") or {}).get("name")),
                "address": st.get("address"),
                "uuid": st.get("uuid"),
            }
    rows = []
    ts = now_utc_iso()
    for (name, lat, lng), m in meta.items():
        if not name:
            continue
        rows.append(
            {
                "source": SOURCE,
                "station": name,
                "lat": lat,
                "lng": lng,
                "city": m["city"],
                "address": m["address"],
                "uuid": m["uuid"],
                "extra": None,
                "updated_at": ts,
            }
        )
    upsert_stations(conn, rows)
    if failed:
        raise RuntimeError(f"Chưa tải được thông tin {failed} tỉnh; sẽ thử lại lần thu thập tiếp theo")
    return len(rows)


def hourly_rain(current, previous, now):
    """Convert cumulative gauge counters to interval rain; unknowns stay NULL."""
    tz = ZoneInfo(TZ)
    now = now or datetime.now(tz)
    ts = now.replace(minute=0, second=0, microsecond=0).strftime("%Y-%m-%d %H:00")
    result = []
    for name, counter in current.items():
        before = previous.get(name)
        if before is None:
            value, text = None, "Không đủ số liệu trước đó"
        elif counter < before:
            value, text = None, "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới"
        else:
            value = round(counter - before, 3)
            text = "Không mưa" if value == 0 else "Mưa"
        result.append({
            "source": SOURCE,
            "station": name,
            "ts": ts,
            "metric": "rain_mm",
            "value": value,
            "value_text": text,
            "unit": "mm",
            "collected_at": now_utc_iso(),
        })
    return result


def interval_measurement(current, baseline, hour_gap):
    """Compute one-hour rain from a cumulative gauge counter.

    Returns (amount_mm_or_None, status_text, advance_baseline).
    """
    if baseline is None:
        return None, "Thiết lập mốc — bỏ qua khoảng trước", True
    if current < baseline:
        return None, "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới", True
    if hour_gap > 1:
        return None, "Bỏ qua giờ bị thiếu — đã lập mốc mới", True
    amount = round(current - baseline, 3)
    return amount, ("Không mưa" if amount == 0 else "Mưa"), hour_gap == 1


def _refresh_metadata(conn, observed_at):
    last = conn.execute(
        "SELECT value FROM collector_state WHERE key='vrain_metadata_at'"
    ).fetchone()
    if last and observed_at - int(last["value"]) < 20 * 3600:
        return
    try:
        if refresh_meta(conn):
            conn.execute(
                "INSERT INTO collector_state(key,value) VALUES('vrain_metadata_at',?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (str(observed_at),)
            )
            conn.commit()
    except Exception:
        logging.getLogger(__name__).warning("Không cập nhật được thông tin tỉnh/trạm Vrain", exc_info=True)
        if VRAIN_PROVINCE_FILTER and not conn.execute(
            "SELECT 1 FROM stations WHERE source=? AND city IS NOT NULL LIMIT 1", (SOURCE,)
        ).fetchone():
            raise RuntimeError("Chưa có thông tin tỉnh để áp dụng bộ lọc Vrain")


def collect(conn, now=None, run_id=None):
    """Save the current counter and its interval atomically, retaining the opening baseline."""
    now = now or datetime.now(ZoneInfo(TZ))
    ts = now.replace(minute=0, second=0, microsecond=0).strftime("%Y-%m-%d %H:00")
    hour_epoch = int(now.replace(minute=0, second=0, microsecond=0).timestamp())
    observed_at = int(now.timestamp())
    payload = _get(VRAIN_ALL_URL).json()
    if not isinstance(payload, list):
        raise RuntimeError("all.json trả về định dạng lạ")
    _refresh_metadata(conn, observed_at)
    city_of = {r["station"]: r["city"] or "" for r in conn.execute(
        "SELECT station, city FROM stations WHERE source=?", (SOURCE,)
    )}
    current, stations = {}, []
    for item in payload:
        name = (item.get("sn") or "").strip()
        if not name or name in current:
            continue
        if VRAIN_PROVINCE_FILTER and not any(
            k.casefold() in city_of.get(name, "").casefold() for k in VRAIN_PROVINCE_FILTER
        ):
            continue
        raw = item.get("d")
        if isinstance(raw, bool):
            continue
        try:
            counter = float(raw)
        except (TypeError, ValueError):
            continue
        if not math.isfinite(counter) or counter < 0:
            continue
        current[name] = counter
        stations.append(dict(source=SOURCE, station=name, lat=item.get("lt"), lng=item.get("lg"),
            city=None, address=None, uuid=None, extra=None, updated_at=now_utc_iso()))
    if not current:
        raise RuntimeError("Không có số đo Vrain hợp lệ phù hợp bộ lọc tỉnh")

    # Network requests finish before acquiring the writer lock. State and readings commit together.
    conn.execute("BEGIN IMMEDIATE")
    try:
        upsert_stations(conn, stations, commit=False)
        saved = {r["station"]: r for r in conn.execute(
            """SELECT s.id, s.station, c.counter, c.observed_at,
                      i.hour_epoch, i.opening_counter, i.invalid_reason,
                      h.hour_epoch legacy_hour, h.counter legacy_counter
               FROM stations s LEFT JOIN vrain_counters c ON c.station_id=s.id
               LEFT JOIN vrain_interval_state i ON i.station_id=s.id
               LEFT JOIN vrain_hour_baselines h ON h.station_id=s.id WHERE s.source=?""", (SOURCE,)
        )}
        rows = []
        for name, counter in current.items():
            previous = saved[name]
            if previous["observed_at"] is not None and observed_at < previous["observed_at"]:
                continue
            opening, reason = None, "Thiết lập mốc — bỏ qua khoảng trước"
            if previous["counter"] is not None:
                previous_hour = previous["observed_at"] // 3600 * 3600
                gap = (hour_epoch - previous_hour) // 3600
                if previous["hour_epoch"] == hour_epoch:
                    opening, reason = previous["opening_counter"], previous["invalid_reason"]
                elif gap == 1:
                    opening, reason = previous["counter"], None
                elif gap > 1:
                    reason = "Bỏ qua giờ bị thiếu — đã lập mốc mới"
                # Recover a legacy opening from raw counters, never the old calculated rain.
                elif gap == 0 and previous["hour_epoch"] is None:
                    old = conn.execute(
                        "SELECT value FROM readings WHERE station_id=? AND ts=? AND metric='rain_mm'",
                        (previous["id"], hour_epoch),
                    ).fetchone()
                    raw = conn.execute(
                        "SELECT value FROM readings WHERE station_id=? AND ts=? AND metric='rain_counter_mm'",
                        (previous["id"], hour_epoch - 3600),
                    ).fetchone()
                    if old is not None and old["value"] is not None and raw is not None and raw['value'] is not None:
                        reset = previous['legacy_hour'] == hour_epoch and previous['legacy_counter'] < raw['value']
                        if previous['counter'] >= raw['value'] and not reset:
                            opening, reason = raw['value'], None
                if counter < previous["counter"]:
                    opening, reason = None, "Bộ đếm giảm/đặt lại — bỏ qua khoảng này, đã lập mốc mới"
            amount = round(counter - opening, 3) if opening is not None else None
            note = reason if amount is None else ("Không mưa" if amount == 0 else "Mưa")
            rows.append(dict(source=SOURCE, station=name, ts=ts, metric="rain_mm", value=amount, value_text=note))
            rows.append(dict(source=SOURCE, station=name, ts=ts, metric="rain_counter_mm", value=counter,
                value_text="Số đo cộng dồn tại mốc giờ — không phải lượng mưa trong giờ"))
            conn.execute(
                """INSERT INTO vrain_interval_state VALUES(?,?,?,?) ON CONFLICT(station_id)
                   DO UPDATE SET hour_epoch=excluded.hour_epoch,opening_counter=excluded.opening_counter,
                                 invalid_reason=excluded.invalid_reason""",
                (previous["id"], hour_epoch, opening, reason),
            )
            conn.execute(
                """INSERT INTO vrain_counters VALUES(?,?,?) ON CONFLICT(station_id)
                   DO UPDATE SET counter=excluded.counter,observed_at=excluded.observed_at""",
                (previous["id"], counter, observed_at),
            )
        changed = upsert_readings(conn, rows, run_id=run_id, commit=False)
        conn.commit()
        return changed
    except Exception:
        conn.rollback()
        raise
