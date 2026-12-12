from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

import pytest
from openpyxl import load_workbook

from app import db, excel, export_daily, util


def add_readings(conn, source, station, *observations, city=None, lat=None, lng=None):
    conn.execute(
        "INSERT INTO stations (source, station, city, lat, lng) VALUES (?, ?, ?, ?, ?)",
        (source, station, city, lat, lng),
    )
    db.upsert_readings(
        conn,
        [
            {"source": source, "station": station, "ts": ts, "metric": metric,
             "value": value, "value_text": note}
            for ts, metric, value, note in observations
        ],
    )


def sheet_values(path, title, max_col=None):
    workbook = load_workbook(path, read_only=True)
    try:
        return list(workbook[title].iter_rows(values_only=True, max_col=max_col))
    finally:
        workbook.close()


@pytest.fixture
def near_midnight(monkeypatch):
    class FrozenDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            instant = datetime(2026, 12, 6, 18, 5, tzinfo=timezone.utc)
            return instant.astimezone(tz) if tz is not None else instant.replace(tzinfo=None)

    monkeypatch.setattr(util, "datetime", FrozenDateTime)


def test_workbook_and_row_filters_match_raw_observations(db_conn, tmp_path):
    add_readings(
        db_conn, "vrain", "Điểm %_ A",
        ("2026-12-05 23:00", "rain_mm", 9, None),
        ("2026-12-06 00:00", "rain_mm", 0, "Không mưa"),
        ("2026-12-06 00:00", "rain_counter_mm", 5, None),
        ("2026-12-07 00:00", "rain_mm", 6, None),
        city="Đắk Lắk", lat=12.6, lng=108.1,
    )
    add_readings(db_conn, "vrain", "Điểm 12 A", ("2026-12-06 01:00", "rain_mm", 1, None), city="Đắk Lắk")
    add_readings(db_conn, "vrain", "Điểm %_ B", ("2026-12-06 02:00", "rain_mm", 2, None), city="Đắk Nông")
    add_readings(db_conn, "buonkuop", "Điểm %_ C", ("2026-12-06 03:00", "rain_mm", 3, None), city="Đắk Lắk")

    args = (["vrain"], "2026-12-06", "2026-12-06", "%_")
    filters = {"city": "Đắk Lắk", "metric": "rain_mm"}
    rows = list(excel.fetch_rows(db_conn, *args, **filters))
    assert [(row["station"], row["ts"], row["metric"], row["value"]) for row in rows] == [
        ("Điểm %_ A", "2026-12-06 00:00", "rain_mm", 0)
    ]

    path, counts = excel.build_workbook(*args, tmp_path / "filtered.xlsx", **filters)
    assert counts == {"vrain": 1}
    assert sheet_values(path, "Vrain") == [
        ("Trạm", "Chỉ số", "Đơn vị", "2026-12-06 00:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ"),
        ("Điểm %_ A", "Lượng mưa trong giờ", "mm", 0, "Đắk Lắk", 12.6, 108.1),
    ]
    info = sheet_values(path, "ThongTin")
    assert any(row[:2] == ("Lọc tỉnh / thành", "Đắk Lắk") for row in info)
    assert any(row[:2] == ("Lọc chỉ số", "rain_mm") for row in info)


def test_kttv_export_preserves_quarter_hours_nulls_and_zero(db_conn, tmp_path):
    add_readings(
        db_conn, "buonkuop", "TTV Ea H’leo",
        ("2026-12-06 08:00", "water_level_m", None, None),
        ("2026-12-06 08:15", "water_level_m", 0, None),
        ("2026-12-06 08:45", "water_level_m", 4.2, None),
    )
    add_readings(db_conn, "buonkuop", "Hồ Buôn Kuốp", ("2026-12-06 08:30", "water_level_m", 7, None))

    path, counts = excel.build_workbook(["buonkuop"], out_path=tmp_path / "quarter-hours.xlsx")
    assert counts == {"buonkuop": 4}
    assert sheet_values(path, "BuonKuop", max_col=7) == [
        ("Trạm", "Chỉ số", "Đơn vị", "2026-12-06 08:00", "2026-12-06 08:15", "2026-12-06 08:30", "2026-12-06 08:45"),
        ("Hồ Buôn Kuốp", "Mực nước", "m", None, None, 7, None),
        ("TTV Ea H’leo", "Mực nước", "m", None, 0, None, 4.2),
    ]


def test_vrain_sheet_splits_timestamps_and_keeps_identity_and_coordinates(db_conn, tmp_path, monkeypatch):
    monkeypatch.setattr(excel, "MAX_COLUMNS", 8, raising=False)
    add_readings(
        db_conn, "vrain", "Đèo cao",
        ("2026-12-06 07:00", "rain_mm", 1, None),
        ("2026-12-06 08:00", "rain_mm", None, "Thiếu mốc"),
        ("2026-12-06 09:00", "rain_mm", 3, None),
        city="Đà Nẵng", lat=16, lng=108,
    )
    add_readings(
        db_conn, "vrain", "An Lão",
        ("2026-12-06 08:00", "rain_mm", 0, None),
        city="Đà Nẵng", lat=16.1, lng=108.1,
    )
    add_readings(db_conn, "vrain", "Hồ Kẻ Gỗ", ("2026-12-06 09:00", "rain_mm", 4, None), city="Hà Tĩnh")

    path, counts = excel.build_workbook(out_path=tmp_path / "split.xlsx")
    workbook = load_workbook(path, read_only=True)
    try:
        assert workbook.sheetnames == ["Vrain", "Vrain_2", "BuonKuop", "ThongTin"]
    finally:
        workbook.close()
    assert counts == {"vrain": 5, "buonkuop": 0}
    first, second = sheet_values(path, "Vrain"), sheet_values(path, "Vrain_2")
    assert [row[0] for row in first[1:]] == ["An Lão", "Đèo cao", "Hồ Kẻ Gỗ"]
    assert first[0][3:] == ("2026-12-06 07:00", "2026-12-06 08:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ")
    assert first[2][3:] == (1, "Thiếu mốc", "Đà Nẵng", 16, 108)
    assert second[0][3:] == ("2026-12-06 09:00", "Tỉnh / Thành", "Vĩ độ", "Kinh độ")
    assert second[2] == ("Đèo cao", "Lượng mưa trong giờ", "mm", 3, "Đà Nẵng", 16, 108)
    assert all(len(row) <= 8 for row in [*first, *second])


def test_external_text_remains_literal_excel_cells(db_conn, tmp_path):
    add_readings(
        db_conn, "vrain", "=1+2",
        ("2026-12-06 11:00", "=5+6", None, "=3+4"),
        city="#N/A",
    )
    path, _ = excel.build_workbook(["vrain"], station_like="=1+2", out_path=tmp_path / "literal.xlsx")
    workbook = load_workbook(path, read_only=True)
    try:
        row = list(workbook["Vrain"].iter_rows(min_row=2))[0]
        assert [(row[i].value, row[i].data_type) for i in (0, 1, 3, 4)] == [
            ("=1+2", "s"), ("=5+6", "s"), ("=3+4", "s"), ("#N/A", "s")
        ]
        assert workbook["ThongTin"]["B5"].data_type == "s"
    finally:
        workbook.close()


def test_simultaneous_exports_are_independent_and_use_vietnam_time(db_conn, tmp_path, monkeypatch, near_midnight):
    monkeypatch.setattr(excel, "EXPORT_DIR", tmp_path)
    add_readings(db_conn, "vrain", "Trạm mưa", ("2026-12-06 08:00", "rain_mm", 0, None))
    add_readings(db_conn, "buonkuop", "TTV An", ("2026-12-06 08:15", "water_level_m", 2, None))

    with ThreadPoolExecutor(max_workers=2) as workers:
        a = workers.submit(excel.build_workbook, ["vrain"])
        b = workers.submit(excel.build_workbook, ["buonkuop"])
        first, second = a.result()[0], b.result()[0]

    assert first != second
    assert sheet_values(first, "Vrain")[1][3] == 0
    assert sheet_values(second, "BuonKuop")[1][-1] == 2
    assert sheet_values(first, "ThongTin")[1][:2] == ("Xuất lúc", "2026-12-07 01:05:00")
    assert first.name.startswith("quantrac_20261207_010500_")


def test_export_metadata_describes_hourly_rain_and_counter_separately(db_conn, tmp_path):
    path, _ = excel.build_workbook(out_path=tmp_path / "metadata.xlsx")
    notes = {row[0]: row[2] for row in sheet_values(path, "ThongTin") if len(row) >= 3}
    assert "chênh lệch" in notes.get("rain_mm", "").casefold()
    assert "cộng dồn" in notes.get("rain_counter_mm", "").casefold()


def test_daily_export_defaults_to_yesterday_in_vietnam(db_conn, tmp_path, monkeypatch, near_midnight):
    monkeypatch.setattr(export_daily, "EXCEL_DIR", tmp_path)
    monkeypatch.setattr(export_daily.sys, "argv", ["app.export_daily"])
    add_readings(
        db_conn, "vrain", "Trạm mưa",
        ("2026-12-05 23:00", "rain_mm", 9, None),
        ("2026-12-06 23:00", "rain_mm", 0, None),
        ("2026-12-07 00:00", "rain_mm", 5, None),
    )

    export_daily.main()

    assert [path.name for path in tmp_path.glob("*.xlsx")] == ["quantrac_2026-12-06.xlsx"]
    assert sheet_values(tmp_path / "quantrac_2026-12-06.xlsx", "Vrain")[0][3] == "2026-12-06 23:00"
