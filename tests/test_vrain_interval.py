from datetime import datetime
from zoneinfo import ZoneInfo

from app.collectors.vrain import hourly_rain, interval_measurement

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


def test_5mm_increase_means_5mm_rain():
    now = datetime(2026, 11, 16, 7, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 10.0}, {"Hoa Trung": 5.0}, now)[0]
    assert row["ts"] == "2026-11-16 07:00"
    assert row["value"] == 5.0
    assert row["unit"] == "mm"


def test_first_snapshot_has_no_interval_measurement():
    now = datetime(2026, 11, 16, 7, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 10.0}, {}, now)[0]
    assert row["value"] is None


def test_counter_reset_is_not_negative_rain():
    now = datetime(2026, 11, 16, 7, 5, tzinfo=TZ)
    row = hourly_rain({"Hoa Trung": 1.0}, {"Hoa Trung": 10.0}, now)[0]
    assert row["value"] is None
    assert "đặt lại" in row["value_text"]


def test_gap_over_one_hour_is_skipped_and_current_counter_becomes_new_baseline():
    value, note, update_baseline = interval_measurement(18.0, 10.0, hour_gap=2)
    assert value is None
    assert "Bỏ qua" in note
    assert update_baseline is True


def test_next_hour_after_rebaseline_uses_only_new_interval():
    value, note, update_baseline = interval_measurement(23.0, 18.0, hour_gap=1)
    assert value == 5.0
    assert note == "Mưa"
    assert update_baseline is True

def test_same_hour_repeat_reports_total_since_first_sample_without_advancing_baseline():
    value, note, update_baseline = interval_measurement(13.0, 10.0, hour_gap=0)
    assert value == 3.0
    assert note == "Mưa"
    assert update_baseline is False
