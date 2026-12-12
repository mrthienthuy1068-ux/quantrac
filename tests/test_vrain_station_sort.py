from app.display import sort_rows_by_province


def test_vrain_groups_by_city_then_station_name():
    rows = [
        {"source": "vrain", "city": "Đà Nẵng", "station": "Zeta", "ts": "2026-11-16 10:00", "metric": "rain_mm"},
        {"source": "vrain", "city": "Hà Nội", "station": "Zulu", "ts": "2026-11-16 10:00", "metric": "rain_mm"},
        {"source": "vrain", "city": "Đà Nẵng", "station": "Alpha", "ts": "2026-11-16 10:00", "metric": "rain_mm"},
    ]

    result = sort_rows_by_province(rows)

    assert [(r["city"], r["station"]) for r in result] == [
        ("Đà Nẵng", "Alpha"), ("Đà Nẵng", "Zeta"), ("Hà Nội", "Zulu")
    ]
