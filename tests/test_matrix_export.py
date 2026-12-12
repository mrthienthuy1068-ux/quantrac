from app.excel import timestamp_header


def test_timestamp_columns_show_actual_timestamps_not_index_labels():
    times = ["2026-11-15 18:00", "2026-11-16 00:00", "2026-11-16 01:00"]

    headers = timestamp_header(times)

    assert headers == times
    assert all(not label.startswith("i") for label in headers)
