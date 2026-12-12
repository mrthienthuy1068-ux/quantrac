from datetime import datetime
from zoneinfo import ZoneInfo

from app.collectors.vrain import hourly_rain

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


def test_cumulative_counter_is_converted_to_hourly_rain():
    now = datetime(2026, 11, 16, 8, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 10.0}, {"Hoa Trung": 5.0}, now)[0]
    assert row["station"] == "Hoa Trung"
    assert row["ts"] == "2026-11-16 08:00"
    assert row["metric"] == "rain_mm"
    assert row["value"] == 5.0
    assert row["value_text"] == "Mưa"


def test_first_snapshot_has_no_hourly_amount():
    now = datetime(2026, 11, 16, 8, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 10.0}, {}, now)[0]
    assert row["value"] is None
    assert row["value_text"] == "Không đủ số liệu trước đó"


def test_counter_reset_does_not_create_negative_rain():
    now = datetime(2026, 11, 16, 8, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 1.0}, {"Hoa Trung": 10.0}, now)[0]
    assert row["value"] is None
    assert "đặt lại" in row["value_text"]
    assert "bỏ qua" in row["value_text"]


def test_missing_previous_station_is_not_assumed_zero():
    now = datetime(2026, 11, 16, 8, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 2.0}, {"Other": 1.0}, now)[0]
    assert row["value"] is None
    assert row["value_text"] == "Không đủ số liệu trước đó"
