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
