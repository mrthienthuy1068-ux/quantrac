"""Thu thập thông số quan trắc hồ chứa thủy điện lưu vực sông Srêpôk (buonkuop.vn).

Trang nguồn: https://buonkuop.vn:2016/pclb/quantrac.aspx (HTML server-side, không cần đăng nhập)
Mỗi hồ/trạm là một card <h5 class="card-title">TÊN</h5> + bảng số liệu theo giờ.
Cột: MNH (mực nước hồ), LLV (lưu lượng về), LLCM (lưu lượng chạy máy),
     LLMT, LLXT (lưu lượng xả tràn), LLGS — đơn vị m3/s.
"""
import math
import re
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import httpx

from ..config import BUONKUOP_URL, HTTP_UA, TZ
from ..db import now_utc_iso, set_station_profiles, upsert_readings, upsert_stations

SOURCE = "buonkuop"

# mã cột trên trang nguồn -> (metric, nhãn tiếng Việt, đơn vị)
COLUMNS = {
    "MNH": ("water_level_m", "Mực nước hồ", "m"),
    "LLV": ("inflow_m3s", "Lưu lượng về", "m³/s"),
    "LLCM": ("turbine_flow_m3s", "Lưu lượng chạy máy", "m³/s"),
    "LLXT": ("spill_flow_m3s", "Lưu lượng xả tràn", "m³/s"),
    "LLMT": ("llmt_m3s", "LLMT", "m³/s"),
    "LLGS": ("llgs_m3s", "LLGS", "m³/s"),
    "Mực nước (m)": ("water_level_m", "Mực nước", "m"),
}

DATE_RE = re.compile(r"(\d{1,2})\s*/\s*(\d{1,2})\D{0,24}?(\d{1,2})\s*:\s*(\d{2})")


def _get(url, timeout=60, attempts=3):
    last = None
    for i in range(attempts):
        try:
            r = httpx.get(
                url,
                timeout=timeout,
                follow_redirects=True,
                headers={"User-Agent": HTTP_UA, "Accept-Language": "vi,en"},
            )
            r.raise_for_status()
            r.encoding = r.encoding or "utf-8"
            return r
        except Exception as exc:  # noqa: BLE001
            last = exc
            time.sleep(2 * (i + 1))
    raise RuntimeError(f"GET {url} thất bại: {last}")


def _clean(fragment):
    text = re.sub(r"<(script|style).*?</\1>", " ", fragment, flags=re.S | re.I)
    text = re.sub(r"<br\s*/?>", " ", text, flags=re.I)
    text = re.sub(r"<[^>]+>", " ", text)
    text = text.replace("&nbsp;", " ").replace("&sum;", "Σ").replace("&amp;", "&")
    return re.sub(r"\s+", " ", text).strip()


def _num(text):
    if text is None:
        return None
    t = text.strip().replace(" ", "")
    if t in ("", "-", "…", "...", "–"):
        return None
    if "," in t and "." in t:          # 1.234,5 -> 1234.5
        t = t.replace(".", "").replace(",", ".")
    elif "," in t:                     # 554,8 -> 554.8
        t = t.replace(",", ".")
    try:
        value = float(t)
        return value if math.isfinite(value) else None
    except ValueError:
        return None


def _parse_ts(text, now):
    m = DATE_RE.search(text)
    if not m:
        return None
    day, month, hour, minute = (int(x) for x in m.groups())
    year = now.year
    for _ in range(3):
        try:
            dt = datetime(year, month, day, hour, minute, tzinfo=now.tzinfo)
        except ValueError:
            return None
        if dt - now > timedelta(days=200):  # dữ liệu cuối năm trước
            year -= 1
            continue
        if now - dt > timedelta(days=400):
            year += 1
            continue
        return dt
    return None


def _pump_rows(html, now, collected):
    """Bảng trạm bơm (Ký hiệu | Tên trạm | Mực nước | Sân/đường/đê) — giá trị hiện tại, không có cột giờ."""
    idx = html.find("Ký hiệu")
    if idx < 0:
        return []
    start = html.rfind("<table", 0, idx)
    end = html.find("</table>", idx)
    if start < 0 or end < 0:
        return []
    chunk = html[start:end]
    out = []
    for tr in re.findall(r"<tr.*?</tr>", chunk, flags=re.S | re.I):
        cells = [_clean(c) for c in re.findall(r"<td.*?</td>", tr, flags=re.S | re.I)]
        if len(cells) < 4:
            continue
        name = cells[1]
        if not name or name.lower().startswith("tên trạm"):
            continue
        value = _num(cells[2])
        note = cells[3] or None
        out.append(
            {
                "source": SOURCE,
                "station": name,
                "ts": now.replace(minute=0, second=0, microsecond=0).strftime("%Y-%m-%d %H:%M"),
                "metric": "water_level_m",
                "value": value,
                "value_text": f"Cao độ sân/đường: {note}" if note else None,
                "unit": "m",
                "collected_at": collected,
            }
        )
    return out


def collect(conn, now=None, run_id=None):
    tz = ZoneInfo(TZ)
    now = now or datetime.now(tz)
    collected = now_utc_iso()
    current_hour = now.replace(minute=0, second=0, microsecond=0)
    html = _get(BUONKUOP_URL).text

    blocks = re.split(r'<h5[^>]*class="[^"]*card-title[^"]*"[^>]*>', html, flags=re.I)[1:]
    if not blocks:
        raise RuntimeError("Không tìm thấy khối trạm nào trong HTML nguồn")

    rows, seen, reservoirs = [], set(), set()
    for block in blocks:
        name_m = re.match(r"(.*?)</h5>", block, flags=re.S | re.I)
        if not name_m:
            continue
        station = _clean(name_m.group(1))
        if not station:
            continue
        body = block[name_m.end():]
        table_m = re.search(r"<table.*?</table>", body, flags=re.S | re.I)
        if not table_m:
            continue
        table = table_m.group(0)
        trs = re.findall(r"<tr.*?</tr>", table, flags=re.S | re.I)
        if len(trs) < 2:
            continue

        header = [_clean(c) for c in re.findall(r"<th.*?</th>", trs[0], flags=re.S | re.I)]
        if not header:
            continue
        if "MNH" in header:
            reservoirs.add(station)

        for tr in trs[1:]:
            cells = [_clean(c) for c in re.findall(r"<td.*?</td>", tr, flags=re.S | re.I)]
            if not cells:
                continue
            ts = _parse_ts(cells[0], now)

            # Bảng trạm bơm: Ký hiệu | Tên trạm | Mực nước | Sân/đường/đê  (giá trị hiện tại)
            if header[0].lower().startswith(("ký hiệu", "ky hieu")):
                pname = cells[1] if len(cells) > 1 else ""
                if not pname:
                    continue
                value = _num(cells[2]) if len(cells) > 2 else None
                note = cells[3] if len(cells) > 3 else None
                rows.append(
                    {
                        "source": SOURCE,
                        "station": pname,
                        "ts": current_hour.strftime("%Y-%m-%d %H:%M"),
                        "metric": "water_level_m",
                        "value": value,
                        "value_text": f"Cao độ sân/đường: {note}" if note else None,
                        "unit": "m",
                        "collected_at": collected,
                    }
                )
                seen.add(pname)
                continue

            if ts is None:
                continue
            ts_str = ts.strftime("%Y-%m-%d %H:%M")
            if station.lower().startswith("ttv "):
                value = _num(cells[1]) if len(cells) > 1 else None
                if value is None:
                    continue
                rows.append(
                    {
                        "source": SOURCE,
                        "station": station,
                        "ts": ts_str,
                        "metric": "water_level_m",
                        "value": value,
                        "value_text": "Mực nước quan trắc KTTV",
                        "unit": "m",
                        "collected_at": collected,
                    }
                )
                seen.add(station)
                continue

            for idx, code in enumerate(header[1:], start=1):
                code = code.strip()
                meta = COLUMNS.get(code)
                if not meta:
                    continue
                if idx >= len(cells):
                    continue
                value = _num(cells[idx])
                if value is None:
                    continue
                metric, _label, unit = meta
                rows.append(
                    {
                        "source": SOURCE,
                        "station": station,
                        "ts": ts_str,
                        "metric": metric,
                        "value": value,
                        "value_text": None,
                        "unit": unit,
                        "collected_at": collected,
                    }
                )
            seen.add(station)

    pump = _pump_rows(html, now, collected)
    rows.extend(pump)
    for r in pump:
        seen.add(r["station"])

    if not any(row["value"] is not None for row in rows):
        raise RuntimeError("Nguồn Buôn Kuốp không trả về số đo hợp lệ")

    stations = [dict(source=SOURCE, station=s, lat=None, lng=None, city=None, address=None,
                     uuid=None, extra=BUONKUOP_URL, updated_at=collected) for s in sorted(seen)]
    with conn:
        upsert_stations(conn, stations, commit=False)
        set_station_profiles(conn, [("reservoir", None, SOURCE, s) for s in reservoirs])
        changed = upsert_readings(conn, rows, run_id=run_id, commit=False)
    return changed
