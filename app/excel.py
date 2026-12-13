"""Xuất dữ liệu ra Excel (.xlsx) — ghi theo chế độ write-only để chịu được dữ liệu lớn."""
from contextlib import closing
from pathlib import Path
from tempfile import NamedTemporaryFile

from openpyxl import Workbook
from openpyxl.cell.cell import ERROR_CODES, WriteOnlyCell
from openpyxl.utils import get_column_letter

from .config import EXPORT_DIR
from .db import connect
from .display import _sort_key
from .metrics import CATEGORIES, METRIC_LABELS, METRIC_UNITS, SOURCE_LABELS, SOURCE_SHEETS, metric_label
from .util import day_bounds, now_local, observation_ts as fmt_ts

MAX_COLUMNS = 16_384
READINGS_JOIN = "FROM readings r JOIN monitoring_stations s ON s.id = r.station_id"


def timestamp_header(times):
    """Return the exact timestamps in chronological order."""
    return sorted(times)


def _selection(sources, lo, hi, station_like, city, metric, category):
    placeholders = ",".join("?" for _ in sources)
    clauses = [f"s.source IN ({placeholders})", "r.ts BETWEEN ? AND ?"]
    params = [*sources, lo, hi]
    if station_like:
        literal = station_like.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        clauses.append("s.station LIKE ? ESCAPE '\\'")
        params.append(f"%{literal}%")
    if city:
        clauses.append("s.city = ?")
        params.append(city)
    if metric:
        clauses.append("r.metric = ?")
        params.append(metric)
    if category:
        clauses.append("s.category = ?")
        params.append(category)
    return " AND ".join(clauses), params


def fetch_rows(conn, sources, start=None, end=None, station_like=None, *, city=None, metric=None, category=None):
    """Sinh ra dict từng dòng dữ liệu (đã join tên trạm, đổi epoch -> giờ VN)."""
    lo, hi = day_bounds(start, end)
    where, params = _selection(list(sources or SOURCE_SHEETS), lo, hi, station_like, city, metric, category)
    sql = f"""
        SELECT s.source, s.station, s.city, s.lat, s.lng,
               r.ts, r.metric, r.value, r.value_text
        {READINGS_JOIN}
        WHERE {where}
        ORDER BY s.source, r.ts, s.station, r.metric
    """
    for r in conn.execute(sql, params):
        yield {
            "source": r["source"],
            "station": r["station"],
            "ts": fmt_ts(r["ts"]),
            "metric": r["metric"],
            "value": r["value"],
            "value_text": r["value_text"],
            "unit": METRIC_UNITS.get(r["metric"], ""),
            "city": r["city"],
            "lat": r["lat"],
            "lng": r["lng"],
        }


def _literal_cell(ws, value):
    if isinstance(value, str) and (value.startswith("=") or value in ERROR_CODES):
        cell = WriteOnlyCell(ws, value=value)
        cell.data_type = "s"
        return cell
    return value


def _append(ws, row):
    ws.append(_literal_cell(ws, value) for value in row)


def _matrix_sheets(wb, source, timestamps):
    """Repeat the station and coordinate columns in every time range."""
    coordinates = ["Tỉnh / Thành", "Vĩ độ", "Kinh độ"] if source == "vrain" else []
    if source == "vgtb":
        coordinates = ["Mã trạm / hồ", "Nhóm quan trắc", "Tỉnh / Thành"]
    time_capacity = MAX_COLUMNS - 3 - len(coordinates)
    title = SOURCE_SHEETS[source]
    for part, offset in enumerate(range(0, len(timestamps) or 1, time_capacity), start=1):
        times = timestamps[offset : offset + time_capacity]
        ws = wb.create_sheet(title if part == 1 else f"{title}_{part}")
        ws.freeze_panes = "A2"
        for column, width in zip(("A", "B", "C"), (34, 24, 10)):
            ws.column_dimensions[column].width = width
        if times:
            time_columns = ws.column_dimensions["D"]
            time_columns.width = 16
            time_columns.min = 4
            time_columns.max = 3 + len(times)
        if coordinates:
            for column, width in enumerate((18, 11, 11), start=4 + len(times)):
                ws.column_dimensions[get_column_letter(column)].width = width
        ws.append(["Trạm", "Chỉ số", "Đơn vị", *(fmt_ts(ts) for ts in times), *coordinates])
        yield ws, times


def _write_matrix(wb, conn, source, lo, hi, station_like, city, metric, category):
    where, params = _selection([source], lo, hi, station_like, city, metric, category)
    timestamps = timestamp_header(
        r["ts"] for r in conn.execute(f"SELECT DISTINCT r.ts {READINGS_JOIN} WHERE {where}", params)
    )
    sheets = list(_matrix_sheets(wb, source, timestamps))
    groups = conn.execute(
        f"""
        SELECT s.id, s.station, s.city, s.lat, s.lng, s.uuid, s.category, r.metric
        {READINGS_JOIN}
        WHERE {where}
        GROUP BY s.id, r.metric
        ORDER BY vn_sort(s.city), vn_sort(s.station), vn_sort(r.metric), s.station, r.metric, s.id
        """,
        params,
    )
    count = 0
    for group in groups:
        readings = conn.execute(
            """SELECT ts, value, value_text FROM readings
               WHERE station_id = ? AND metric = ? AND ts BETWEEN ? AND ?""",
            (group["id"], group["metric"], lo, hi),
        )
        values = {
            r["ts"]: r["value"] if r["value"] is not None else r["value_text"]
            for r in readings
        }
        count += len(values)
        labels = [group["station"], metric_label(group["metric"]), METRIC_UNITS.get(group["metric"], "")]
        coords = [group["city"], group["lat"], group["lng"]] if source == "vrain" else []
        if source == "vgtb":
            coords = [group["uuid"], CATEGORIES.get(group["category"]), group["city"]]
        for ws, times in sheets:
            _append(ws, [*labels, *(values.get(ts) for ts in times), *coords])
    return count


def _write_info(wb, exported_at, counts, start, end, station_like, city, metric, category):
    info = wb.create_sheet("ThongTin")
    for row in (
        ["Thông tin xuất dữ liệu"],
        ["Xuất lúc", exported_at.strftime("%Y-%m-%d %H:%M:%S")],
        ["Từ ngày", start or "(tất cả)"],
        ["Đến ngày", end or "(tất cả)"],
        ["Lọc trạm", station_like or "(tất cả)"],
        ["Lọc tỉnh / thành", city or "(tất cả)"],
        ["Lọc chỉ số", metric or "(tất cả)"],
        ["Nhóm quan trắc", CATEGORIES.get(category, "(tất cả)")],
        [],
        ["Nguồn", "Số dòng"],
    ):
        _append(info, row)
    for source, count in counts.items():
        info.append([SOURCE_LABELS.get(source, source), count])
    info.append([])
    info.append(["Chỉ số", "Mô tả", "Cách đọc"])
    notes = {
        "rain_mm": "Chênh lệch giữa bộ đếm mới nhất và mốc tính mưa trong giờ. Ô chữ ghi lý do khi chưa tính được.",
        "rain_counter_mm": "Số đo mưa cộng dồn do Vrain cung cấp tại lần lấy mẫu gần nhất của mốc giờ.",
    }
    for key, label in METRIC_LABELS.items():
        info.append([key, label, notes.get(key)])
    info.append([])
    info.append(["Giờ trong file là giờ Việt Nam (UTC+7)."])
    info.append(["Ô trống biểu thị thiếu mẫu hoặc thiếu giá trị. Số 0 là giá trị quan trắc."])
    info.append(["BuonKuop giữ các mẫu gốc 15 phút và các mã LLMT/LLGS từ trang nguồn."])


def build_workbook(sources=None, start=None, end=None, station_like=None, out_path=None, *, city=None, metric=None, category=None):
    """Tạo file Excel. Trả về (đường dẫn, dict số quan trắc theo nguồn)."""
    lo, hi = day_bounds(start, end)
    exported_at = now_local()
    wb = Workbook(write_only=True)
    with closing(connect()) as conn:
        conn.create_function("vn_sort", 1, _sort_key, deterministic=True)
        conn.execute("BEGIN")
        selected = [s for s in (sources or []) if s in SOURCE_SHEETS]
        if not selected:
            if category:
                selected = [r[0] for r in conn.execute(
                    "SELECT DISTINCT source FROM monitoring_stations WHERE category=? ORDER BY source", (category,))]
            else:
                selected = ["vrain", "buonkuop"]
                if conn.execute("SELECT 1 FROM stations WHERE source='vgtb' LIMIT 1").fetchone():
                    selected.append("vgtb")
        counts = {
            source: _write_matrix(wb, conn, source, lo, hi, station_like, city, metric, category)
            for source in dict.fromkeys(selected)
        }
    _write_info(wb, exported_at, counts, start, end, station_like, city, metric, category)

    destination = Path(out_path) if out_path else None
    parent = destination.parent if destination else EXPORT_DIR
    parent.mkdir(parents=True, exist_ok=True)
    stamp = exported_at.strftime("%Y%m%d_%H%M%S")
    with NamedTemporaryFile(dir=parent, prefix=f"quantrac_{stamp}_", suffix=".xlsx", delete=False) as temporary:
        path = Path(temporary.name)
    try:
        wb.save(path)
        if destination:
            path.replace(destination)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return destination or path, counts


if __name__ == "__main__":
    import argparse

    ap = argparse.ArgumentParser()
    ap.add_argument("--from", dest="start")
    ap.add_argument("--to", dest="end")
    ap.add_argument("--source", action="append")
    ap.add_argument("--out")
    a = ap.parse_args()
    p, c = build_workbook(a.source, a.start, a.end, None, a.out)
    print(p, c)
