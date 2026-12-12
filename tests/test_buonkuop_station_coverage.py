from datetime import datetime
from zoneinfo import ZoneInfo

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
