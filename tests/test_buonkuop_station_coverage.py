from datetime import datetime
from zoneinfo import ZoneInfo

import httpx
import pytest

from app.collectors import buonkuop
from app.collectors.buonkuop import _parse_ts

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


def test_parse_webforms_timestamp_with_spaces_around_colon():
    now = datetime(2026, 11, 16, 20, 40, tzinfo=TZ)
    ts = _parse_ts("16 / 11 20 : 30", now)
    assert ts == datetime(2026, 11, 16, 20, 30, tzinfo=TZ)


def test_parse_webforms_timestamp_for_station_rows():
    now = datetime(2026, 11, 16, 20, 40, tzinfo=TZ)
    ts = _parse_ts("16 / 11 19 : 45", now)
    assert ts == datetime(2026, 11, 16, 19, 45, tzinfo=TZ)


def test_ktvv_station_tables_are_identified_as_observation_gauges():
    from app.collectors.buonkuop import COLUMNS
    assert COLUMNS["Mực nước (m)"][0] == "water_level_m"


def test_pump_data_rejects_missing_levels_and_accepts_repeated_zero(db_conn, monkeypatch):
    now = datetime(2026, 12, 7, 8, 15, tzinfo=TZ)

    def collect_level(level):
        html = f"""
        <h5 class="card-title">Trạm bơm</h5>
        <table><tr><th>Ký hiệu</th><th>Tên trạm</th><th>Mực nước</th><th>Sân/đường</th></tr>
        <tr><td>TB1</td><td>Bơm Krông Ana</td><td>{level}</td><td>421,0</td></tr></table>"""
        monkeypatch.setattr(buonkuop, "_get", lambda _: httpx.Response(200, text=html))
        return buonkuop.collect(db_conn, now)

    for invalid in ("-", "NaN"):
        with pytest.raises(RuntimeError, match="Buôn Kuốp không trả về số đo hợp lệ"):
            collect_level(invalid)
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 0
    assert collect_level("0") == 1
    assert collect_level("0") == 0
