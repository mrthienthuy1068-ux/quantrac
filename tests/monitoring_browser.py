"""Exercise the shared monitoring UI against each runtime's real endpoints."""

import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect


def seed_kttv_catalog(data_dir):
    """Add two named stations with no readings to the smoke test's temporary database."""
    with closing(sqlite3.connect(Path(data_dir) / "quantrac.db")) as conn, conn:
        for code, name, river in [("71521", "Cẩm Lệ", "Cẩm Lệ"), ("71529", "Nông Sơn", "Thu Bồn")]:
            station = conn.execute("""
                INSERT INTO stations(source, station, city, uuid, extra)
                VALUES('vgtb', ?, 'TP. Đà Nẵng', ?, json_object('river', ?))
            """, ("kttv/" + code, code, river))
            conn.execute("INSERT INTO station_profiles(station_id, category, display_name) VALUES(?, 'kttv', ?)",
                         (station.lastrowid, name))


def check_monitoring(page):
    page.get_by_text("Hồ thủy lợi", exact=True).first.click()
    page.locator("#filter-from").fill("2026-12-07")
    page.locator("#filter-to").fill("2026-12-07")
    page.locator("#apply").click()
    page.locator("#matrix-body").get_by_text("Dung tích hồ").wait_for()
    page.get_by_role("button", name="Mới nhất trong kỳ").click()
    assert page.locator("#matrix-body .latest-value").first.inner_text() == "0"
    assert "08:15" in page.locator("#matrix-body").inner_text()
    assert not page.locator("#time-navigation").is_visible()
    page.locator("#matrix-body button").click()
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
    assert not page.locator("#site-catalog").evaluate("panel => panel.open")
    page.locator("#site-catalog summary").click()
    expect(page.locator("#catalog-body tr")).to_have_count(4)
    assert "2 có số liệu" in page.locator("#catalog-count").inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    check_kttv_catalog(page)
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
