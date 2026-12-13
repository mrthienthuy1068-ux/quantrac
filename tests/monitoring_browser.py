"""Exercise the shared monitoring UI against each runtime's real endpoints."""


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
    page.locator("#site-catalog summary").click()
    page.locator("#catalog-body tr").first.wait_for()
    assert page.locator("#catalog-body tr").count() == 2
    assert "2 có số liệu" in page.locator("#catalog-count").inner_text()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    check_source_alerts(page)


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
