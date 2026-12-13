from datetime import datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from app.collectors import vrain
from app.db import upsert_stations

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


@pytest.fixture
def capture(db_conn, monkeypatch):
    monkeypatch.setattr(vrain, "VRAIN_PROVINCE_FILTER", [])
    monkeypatch.setattr(vrain, "refresh_meta", lambda conn: 0)

    def collect(stamp, amount):
        payload = [{"sn": "Tram A", "d": amount, "lt": 12, "lg": 108}]
        monkeypatch.setattr(vrain, "_get", lambda url: SimpleNamespace(json=lambda: payload))
        vrain.collect(db_conn, now=datetime.fromisoformat(stamp).replace(tzinfo=TZ))
        return db_conn.execute(
            "SELECT value, value_text FROM readings WHERE metric='rain_mm' ORDER BY ts DESC LIMIT 1"
        ).fetchone()

    return collect


def test_repeat_same_hour_preserves_total(capture):
    capture("2026-12-07T07:05", 5)
    assert capture("2026-12-07T08:05", 10)["value"] == 5
    assert capture("2026-12-07T08:06", 10)["value"] == 5
    assert capture("2026-12-07T08:30", 13)["value"] == 8
    assert capture("2026-12-07T09:05", 16)["value"] == 3


def test_initial_hour_remains_unknown_on_repeat(capture):
    capture("2026-12-07T07:05", 5)
    assert capture("2026-12-07T07:30", 8)["value"] is None
    assert capture("2026-12-07T08:05", 12)["value"] == 4


def test_gap_remains_unknown_on_repeat_then_recovers(capture):
    capture("2026-12-07T07:05", 5)
    assert capture("2026-12-07T09:05", 15)["value"] is None
    assert capture("2026-12-07T09:30", 18)["value"] is None
    assert capture("2026-12-07T10:05", 20)["value"] == 2


def test_counter_reset_invalidates_whole_interval(capture):
    capture("2026-12-07T07:05", 5)
    capture("2026-12-07T08:05", 10)
    assert capture("2026-12-07T08:30", 1)["value"] is None
    assert capture("2026-12-07T08:40", 3)["value"] is None
    assert capture("2026-12-07T09:05", 6)["value"] == 3


def test_out_of_order_snapshot_does_not_replace_newer_counter(capture, db_conn):
    capture("2026-12-07T07:05", 5)
    capture("2026-12-07T08:05", 10)
    capture("2026-12-07T07:30", 7)
    assert db_conn.execute("SELECT counter FROM vrain_counters").fetchone()[0] == 10


def test_new_database_province_filter_initializes_metadata(db_conn, monkeypatch):
    monkeypatch.setattr(vrain, "VRAIN_PROVINCE_FILTER", ["Dak Lak"])
    payload = [{"sn": "Tram A", "d": 5}, {"sn": "Tram B", "d": 8}]
    monkeypatch.setattr(vrain, "_get", lambda url: SimpleNamespace(json=lambda: payload))

    def metadata(conn):
        upsert_stations(conn, [dict(source="vrain", station="Tram A", city="Dak Lak",
            lat=None, lng=None, address=None, uuid=None, extra=None, updated_at=None)])
        return 1

    monkeypatch.setattr(vrain, "refresh_meta", metadata)
    vrain.collect(db_conn, now=datetime(2026, 12, 7, 7, 5, tzinfo=TZ))
    assert db_conn.execute("SELECT COUNT(*) FROM vrain_counters").fetchone()[0] == 1


@pytest.mark.parametrize("invalid", [float("inf"), None, False, True])
def test_invalid_counters_are_rejected(capture, db_conn, invalid):
    with pytest.raises(RuntimeError):
        capture("2026-12-07T07:05", invalid)
    assert db_conn.execute("SELECT COUNT(*) FROM readings").fetchone()[0] == 0


@pytest.mark.parametrize('legacy_baseline, latest, saved_rain, current, expected', [
    (10, 13, 3, 14, 9), (1, 9, 8, 10, None),
])
def test_upgrade_uses_previous_hour_raw_counter_not_corrupted_rain(
    capture, db_conn, legacy_baseline, latest, saved_rain, current, expected
):
    from app.db import upsert_readings
    from app.util import to_epoch

    upsert_readings(db_conn, [
        dict(source='vrain', station='Tram A', ts='2026-12-07 07:00', metric='rain_counter_mm', value=5, value_text=None),
        dict(source='vrain', station='Tram A', ts='2026-12-07 08:00', metric='rain_counter_mm', value=latest, value_text=None),
        dict(source='vrain', station='Tram A', ts='2026-12-07 08:00', metric='rain_mm', value=saved_rain, value_text='Mưa'),
    ])
    sid = db_conn.execute("SELECT id FROM stations WHERE station='Tram A'").fetchone()[0]
    db_conn.execute('INSERT INTO vrain_counters VALUES(?,?,?)', (sid, latest, to_epoch('2026-12-07 08:30')))
    db_conn.execute('INSERT INTO vrain_hour_baselines VALUES(?,?,?)', (sid, to_epoch('2026-12-07 08:00'), legacy_baseline))
    db_conn.commit()
    assert capture('2026-12-07T08:45', current)['value'] == expected
    assert capture('2026-12-07T09:05', current + 2)['value'] == 2


def test_partial_metadata_refresh_retries_missing_province_next_run(db_conn, monkeypatch):
    monkeypatch.setattr(vrain, 'VRAIN_PROVINCE_FILTER', ['Dak Lak'])
    missing = True

    def get(url, **kwargs):
        if url == vrain.VRAIN_ALL_URL:
            value = [{'sn': 'Tram A', 'd': 5}]
        elif url == vrain.VRAIN_SUMMARY_URL:
            value = [{'cityId': 'a'}, {'cityId': 'b'}]
        elif url == vrain.VRAIN_CITY_URL.format(city_id='a'):
            if missing:
                raise RuntimeError('temporary source failure')
            value = [{'station': {'name': 'Tram A', 'city': {'name': 'Dak Lak'}}}]
        else:
            value = [{'station': {'name': 'Tram B', 'city': {'name': 'Gia Lai'}}}]
        return SimpleNamespace(json=lambda: value)

    monkeypatch.setattr(vrain, '_get', get)
    with pytest.raises(RuntimeError):
        vrain.collect(db_conn, now=datetime(2026, 12, 7, 7, 5, tzinfo=TZ))
    missing = False
    vrain.collect(db_conn, now=datetime(2026, 12, 7, 8, 5, tzinfo=TZ))
    assert db_conn.execute('SELECT COUNT(*) FROM vrain_counters').fetchone()[0] == 1


def test_failed_reading_write_rolls_back_counter_and_interval(capture, db_conn, monkeypatch):
    capture('2026-12-07T07:05', 5)
    before = [tuple(row) for row in db_conn.execute('SELECT * FROM vrain_interval_state')]
    original = vrain.upsert_readings

    def fail_after_write(*args, **kwargs):
        original(*args, **kwargs)
        raise RuntimeError('disk write failed')

    monkeypatch.setattr(vrain, 'upsert_readings', fail_after_write)
    with pytest.raises(RuntimeError):
        capture('2026-12-07T08:05', 10)
    assert db_conn.execute('SELECT counter FROM vrain_counters').fetchone()[0] == 5
    assert [tuple(row) for row in db_conn.execute('SELECT * FROM vrain_interval_state')] == before
    assert db_conn.execute("SELECT COUNT(*) FROM readings WHERE value=10").fetchone()[0] == 0
    monkeypatch.setattr(vrain, 'upsert_readings', original)
    assert capture('2026-12-07T08:05', 10)['value'] == 5
