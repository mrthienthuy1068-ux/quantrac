"""Exercise the shared monitoring UI against each runtime's real endpoints."""

import re
import sqlite3
from contextlib import closing
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect


def seed_kttv_catalog(data_dir):
    """Seed a real threshold field on one fixture gauge and two gauges without readings."""
    with closing(sqlite3.connect(Path(data_dir) / "quantrac.db")) as conn, conn:
        conn.execute("""
            UPDATE stations SET extra = json_object('river', 'Sông thử', 'bd1', 1.25)
            WHERE source = 'vgtb' AND station = 'kttv/01'
        """)
        conn.executemany("""
            INSERT INTO readings(station_id, ts, metric, value)
            SELECT id, unixepoch('2026-12-05T00:00:00+07:00') + ? * 3600, 'water_level_m', ?
            FROM stations WHERE source='vgtb' AND station='kttv/02'
        """, [(0, -.2), (1, -.1), (2, None), (3, .25), (4, .4), (9, .3), (10, .1 + .2)])
        for code, name, river in [("71521", "Cẩm Lệ", "Cẩm Lệ"), ("71529", "Nông Sơn", "Thu Bồn")]:
            station = conn.execute("""
                INSERT INTO stations(source, station, city, uuid, extra)
                VALUES('vgtb', ?, 'TP. Đà Nẵng', ?, json_object('river', ?))
            """, ("kttv/" + code, code, river))
            conn.execute("INSERT INTO station_profiles(station_id, category, display_name) VALUES(?, 'kttv', ?)",
                         (station.lastrowid, name))


def check_rain_chart(page, shots):
    # The first page of time columns is empty. The chart must load the entire
    # range, including yesterday's 23 actual samples and gap at 04:00.
    page.locator('[data-preset="yesterday"]').click()
    yesterday = date.fromisoformat(page.locator("#filter-to").input_value())
    page.locator("#filter-from").fill((yesterday - timedelta(days=1)).isoformat())
    page.locator("#filter-station").fill("Trạm 01")
    page.locator("#apply").click()
    rows = page.locator("#matrix-body tr")
    expect(rows).to_have_count(2)
    expect(page.locator("#matrix-head .sticky-chart")).to_have_text("Biểu đồ")
    rain = rows.filter(has_text="Lượng mưa trong giờ")
    expect(rain.locator(".sticky-metric")).to_be_hidden()
    expect(rain.locator(".station-metric")).to_be_visible()
    expect(rain.locator(".station-metric")).to_contain_text("mm")
    button = rain.locator(".chart-button")
    expect(button).to_have_attribute("aria-expanded", "false")
    expect(page.locator("#station-panel")).to_be_hidden()
    left = button.bounding_box()["x"]
    page.locator("#matrix-scroll").evaluate("el => el.scrollLeft = el.scrollWidth")
    assert abs(button.bounding_box()["x"] - left) < 1
    button.press("Enter")
    expect(page.locator("#station-dock #station-panel")).to_be_visible()
    expect(page.locator("#station-dialog")).to_be_hidden()
    expect(button).to_have_attribute("aria-expanded", "true")
    expect(page.locator("#series-body tr")).to_have_count(48)
    expect(page.locator("#series-chart .bar").first).to_be_visible()
    expect(page.locator("#series-chart .zero")).to_have_count(3)
    stats = page.locator("#series-stats")
    expect(stats).to_contain_text("Tổng lượng mưa")
    expect(stats).to_contain_text("102,7")
    expect(stats).to_contain_text("4,47")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.screenshot(path=str(shots / "rain-390.png"), full_page=True)
    for period, count in [("6", 6), ("12", 12), ("24", 24), ("all", 48)]:
        tab = page.locator(f'#chart-periods button[data-hours="{period}"]')
        tab.click()
        expect(tab).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#series-body tr")).to_have_count(count)
        if count == 6:
            expect(stats).to_contain_text("32,5")
            expect(page.locator("#series-body tr").first).to_contain_text("18:00")
    page.locator("#time-next").click()
    expect(button).to_have_attribute("aria-expanded", "true")
    for mode in ("latest", "history"):
        page.locator(f'[data-mode="{mode}"]').click()
        expect(page.locator("#matrix-scroll")).to_have_attribute("aria-busy", "false")
        expect(button).to_have_attribute("aria-expanded", "true")
    # A failed refresh must mark the visible data as stale, then recover in place.
    page.route("**/api/series?*", lambda route: route.fulfill(status=503, json={"detail": "Thử lỗi kết nối"}))
    page.locator("#refresh").click()
    expect(page.locator("#station-notice")).to_contain_text("dữ liệu lần trước")
    expect(stats).to_contain_text("102,7")
    page.unroute("**/api/series?*")
    with page.expect_response("**/api/series?*"):
        page.locator("#refresh").click()
    expect(page.locator("#refresh")).to_be_enabled()
    expect(page.locator("#station-notice")).to_be_hidden()
    expect(button).to_have_attribute("aria-expanded", "true")
    # A cumulative counter cannot be totalled as hourly rainfall.
    counter = rows.filter(has_text="Bộ đếm mưa").locator(".chart-button")
    counter.click()
    expect(page.locator("#chart-metric")).to_contain_text("Bộ đếm mưa")
    expect(stats).not_to_contain_text("Tổng lượng mưa")
    expect(button).to_have_attribute("aria-expanded", "false")
    counter.click()
    expect(page.locator("#station-panel")).to_be_hidden()
    page.locator("#filter-station").fill("")


def check_kttv_chart(page, row, shots):
    # Two stations share this display name. Only one has a threshold, a zero
    # reading and an explicit missing value ten seconds later.
    button = row.locator(".chart-button")
    expect(row.locator(".station-metric")).to_contain_text("01")
    button.click()
    expect(page.locator("#station-title")).to_have_text("TTV kiểm thử")
    expect(page.locator("#series-body tr")).to_have_count(3)
    stats = page.locator("#series-stats")
    expect(stats.locator("dd")).to_have_count(4)
    expect(stats).to_contain_text("08:15:10")
    expect(stats).to_contain_text("0,75")
    threshold = page.locator("#chart-threshold")
    expect(threshold).to_contain_text("1,25")
    expect(page.locator("#series-chart .threshold")).to_have_count(1)
    threshold.click()
    expect(threshold).to_have_attribute("aria-pressed", "false")
    expect(page.locator("#series-chart .threshold")).to_have_count(0)
    threshold.click()
    page.set_viewport_size({"width": 1440, "height": 1000})
    expect(row.locator(".sticky-metric")).to_be_visible()
    assert row.locator(".sticky-metric").evaluate("el => getComputedStyle(el).position") == "sticky"
    page.screenshot(path=str(shots / "kttv-1440.png"), full_page=True)
    plot = page.locator("#series-chart")
    tip = page.locator("#chart-tooltip")
    plot.hover()
    expect(tip).to_be_visible()
    plot.press("End")
    expect(tip).to_contain_text("08:15:20")
    expect(tip).to_contain_text(re.compile("Thiếu|Chưa có|Không có", re.IGNORECASE))
    plot.press("ArrowLeft")
    expect(tip).to_contain_text("08:15:10")
    expect(tip).to_contain_text(re.compile(r"\b0(?:[,.]0+)?\s*m\b"))
    plot.press("Home")
    expect(tip).to_contain_text("07:45")
    page.locator("#station-expand").click()
    expect(page.locator("#station-dialog #series-chart svg")).to_be_visible()
    page.keyboard.press("Escape")
    expect(page.locator("#station-dock #series-chart svg")).to_be_visible()
    expect(plot).to_be_in_viewport(ratio=.9)
    page.locator("#station-close").click()
    expect(button).to_be_focused()
    page.set_viewport_size({"width": 390, "height": 844})
    page.locator("#matrix-body tr").filter(has_text="08:20").locator(".chart-button").click()
    expect(page.locator("#series-body tr")).to_have_count(1)
    expect(threshold).to_be_hidden()
    empty = page.locator("#matrix-body tr").filter(has_text="Nông Sơn").locator(".chart-button")
    empty.click()
    expect(page.locator("#chart-no-values")).to_be_visible()
    expect(page.locator("#series-chart")).to_be_hidden()
    page.keyboard.press("Escape")
    expect(empty).to_be_focused()


def check_chart_gaps(page):
    for field in ("from", "to"):
        page.locator("#filter-" + field).fill("2026-12-05")
    page.locator("#apply").click()
    page.locator("#matrix-body tr").filter(has_text="10:00").locator(".chart-button").click()
    expect(page.locator("#series-body tr")).to_have_count(7)
    line = page.locator("#series-chart .series-line")
    # Both the null at 02:00 and the absent hours between 04:00 and 09:00 split the path.
    path = line.get_attribute("d")
    assert path.count("M") == 3 and path.count("L") == 3
    expect(page.locator("#series-stats")).to_contain_text("-0,2")
    page.locator('#chart-periods [data-hours="6"]').click()
    # Only two measurements fall inside six hours. Their difference is floating-point noise.
    expect(page.locator("#series-body tr")).to_have_count(2)
    path = line.get_attribute("d")
    assert path.count("M") == path.count("L") == 1 and "NaN" not in path and "Infinity" not in path
    page.locator("#station-expand").click()
    page.locator("#station-dialog #station-expand").click()
    expect(page.locator("#station-dock #series-chart")).to_be_in_viewport(ratio=.9)
    page.locator("#apply").click()
    expect(page.locator("#station-panel")).to_be_hidden()


def check_monitoring(page, shots):
    check_rain_chart(page, shots)
    page.get_by_text("Hồ thủy lợi", exact=True).first.click()
    page.locator("#filter-from").fill("2026-12-07")
    page.locator("#filter-to").fill("2026-12-07")
    page.locator("#apply").click()
    expect(page.locator("#matrix-body tr")).to_have_count(1)
    expect(page.locator("#matrix-body .station-metric")).to_contain_text("Dung tích hồ")
    page.get_by_role("button", name="Mới nhất trong kỳ").click()
    assert page.locator("#matrix-body .latest-value").first.inner_text() == "0"
    assert "08:15" in page.locator("#matrix-body").inner_text()
    assert not page.locator("#time-navigation").is_visible()
    page.locator("#matrix-body .station-button").click()
    expect(page.locator("#station-dialog")).to_be_visible()
    page.locator("#station-detail").wait_for()
    assert "triệu m³" in page.locator("#chart-metric").inner_text()
    page.keyboard.press("Escape")
    page.get_by_text("Thủy văn (KTTV)", exact=True).first.click()
    page.locator("#filter-source").select_option("vgtb")
    page.locator("#apply").click()
    page.locator("#matrix-body").get_by_text("TTV kiểm thử").first.wait_for()
    row = page.locator("#matrix-body tr").filter(has_text="08:15:20")
    assert row.locator(".latest-value").first.inner_text() == "—"
    assert "08:15:10" in row.inner_text()
    check_kttv_chart(page, row, shots)
    assert not page.locator("#site-catalog").evaluate("panel => panel.open")
    page.locator("#site-catalog summary").click()
    expect(page.locator("#catalog-body tr")).to_have_count(4)
    assert "2 có số liệu" in page.locator("#catalog-count").inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    check_kttv_catalog(page)
    check_chart_gaps(page)
    check_source_alerts(page)


def check_kttv_catalog(page):
    catalog = page.locator("#catalog-body tr")
    search = page.locator("#catalog-search")
    area = page.locator("#catalog-area")
    for term, names in [
        ("da nang", ["Cẩm Lệ", "Nông Sơn"]),
        ("71521", ["Cẩm Lệ"]),
        ("thu bon", ["Nông Sơn"]),
        ("NONG SON", ["Nông Sơn"]),
    ]:
        search.fill(term)
        expect(catalog).to_have_count(len(names))
        for name in names:
            expect(catalog.filter(has_text=name)).to_be_visible()
    area.select_option("Thu Bồn")
    page.locator("#site-catalog summary").click()

    # The shortcut must replace stale rain filters and keep the requested dates.
    page.locator('#data-filters label:has(input[name="category"][value=""])').click()
    page.locator("#filter-source").select_option("vrain")
    page.locator("#filter-city").select_option("Đắk Lắk")
    page.locator("#filter-metric").select_option("rain_mm")
    page.locator("#filter-station").fill("Trạm 01")
    for field in ("from", "to"):
        page.locator("#filter-" + field).fill("2026-12-06")
    with page.expect_response("**/api/matrix?*") as response:
        page.locator("#kttv-stations").click()
    params = parse_qs(urlsplit(response.value.url).query)
    for key, value in {"category": "kttv", "source": "vgtb", "metric": "water_level_m",
                       "from": "2026-12-06", "to": "2026-12-06"}.items():
        assert params[key] == [value]
    assert "station" not in params and "city" not in params
    expect(page.locator('#data-filters input[value="kttv"]')).to_be_checked()
    for key, value in {"source": "vgtb", "metric": "water_level_m", "station": "", "city": ""}.items():
        expect(page.locator("#filter-" + key)).to_have_value(value)
    expect(page.locator("#site-catalog[open]")).to_be_visible()
    expect(search).to_have_value("")
    expect(area).to_have_value("")
    expect(catalog).to_have_count(4)
    for name, code in [("Cẩm Lệ", "71521"), ("Nông Sơn", "71529")]:
        row = catalog.filter(has_text=name)
        expect(row).to_contain_text(code)
        expect(row).to_contain_text("TP. Đà Nẵng")
        expect(row).to_contain_text("Chưa có số liệu")

    button = catalog.filter(has_text="Nông Sơn").get_by_role("button")
    button.click()
    expect(page.locator("#station-title")).to_have_text("Nông Sơn")
    expect(page.locator("#chart-no-values")).to_be_visible()
    page.keyboard.press("Escape")
    expect(button).to_be_focused()

    for mode in ("history", "latest"):
        page.locator(f'[data-mode="{mode}"]').click()
        expect(page.locator("#matrix-scroll")).to_have_attribute("aria-busy", "false")
        expect(page.locator("#matrix-body tr")).to_have_count(4)
        for name in ("Cẩm Lệ", "Nông Sơn"):
            row = page.locator("#matrix-body tr").filter(has_text=name)
            expect(row).to_be_visible()
            expect(row).to_contain_text("Chưa có số liệu")
        expect(page.locator("#time-navigation")).to_be_hidden()
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def check_source_alerts(page):
    summary = page.request.get(page.url.split("#")[0] + "api/summary").json()
    failure = {"id": 100, "status": "error", "finished_at": "2026-12-07T01:05:00Z", "message": "private detail"}
    summary["vrain"].update(status="error", active_error=failure, last_run=failure)
    page.route("**/api/summary", lambda route: route.fulfill(json=summary))
    page.locator("#refresh").click()
    alert = page.locator("#source-alert-vrain")
    alert.wait_for()
    assert "Vrain" in alert.inner_text() and "08:05" in alert.inner_text()
    assert "private detail" not in alert.inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    summary["vrain"].update(status="running", last_run={"status": "running"})
    with page.expect_response("**/api/summary"):
        page.locator("#refresh").click()
    page.locator('[data-source="vrain"] [data-status="running"]').wait_for()
    with page.expect_response("**/api/runs?*") as logs:
        alert.get_by_role("button").click()
    assert "source=vrain" in logs.value.url and "status=error" in logs.value.url and "page=1&" in logs.value.url
    assert page.locator("#log-source").input_value() == "vrain"
    assert page.locator("#log-status").input_value() == "error"
    summary["vrain"].update(status="ok", active_error=None, last_run={"status": "ok"})
    page.locator("#refresh").click()
    page.locator("#source-recovery").wait_for()
    assert "Vrain" in page.locator("#source-recovery").inner_text()
    assert alert.count() == 0
    # A successful retry and the start of a new run can both occur between refreshes.
    summary["vrain"].update(status="error", active_error=failure, last_run=failure)
    page.locator("#refresh").click()
    alert.wait_for()
    summary["vrain"].update(status="running", active_error=None, last_run={"status": "running"},
                            last_success="2026-12-07T02:05:00Z")
    page.locator("#refresh").click()
    page.locator('[data-source="vrain"] [data-status="running"]').wait_for()
    assert alert.count() == 0
    assert "Vrain" in page.locator("#source-recovery").inner_text()
    page.unroute("**/api/summary")
