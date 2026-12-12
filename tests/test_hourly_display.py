from app.display import hourly_display_rows


def test_ktvv_uses_exact_hour_observation_not_latest_quarter_hour():
    rows = [
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:00", "value": 100.1},
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:15", "value": 100.2},
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:30", "value": 100.3},
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:45", "value": 100.4},
    ]

    result = hourly_display_rows(rows)

    assert len(result) == 1
    assert result[0]["ts"] == "2026-11-16 10:00"
    assert result[0]["value"] == 100.1


def test_non_ktvv_hourly_measurements_are_not_aggregated():
    rows = [
        {"source": "buonkuop", "station": "BUÔN KUỐP", "metric": "Mực nước", "ts": "2026-11-16 10:00", "value": 410.1},
        {"source": "buonkuop", "station": "BUÔN KUỐP", "metric": "Mực nước", "ts": "2026-11-16 10:15", "value": 410.2},
    ]

    result = hourly_display_rows(rows)

    assert result == rows


def test_ktvv_hour_without_exact_hour_observation_is_omitted():
    rows = [
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:15", "value": 100.2},
        {"source": "buonkuop", "station": "TTV A", "metric": "Mực nước", "ts": "2026-11-16 10:45", "value": 100.4},
    ]
    assert hourly_display_rows(rows) == []
