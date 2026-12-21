"""Real-browser integration check for the optional Node.js Quan trac server.

Run:
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/node/browser_smoke.py
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from time import monotonic, sleep
from urllib.request import urlopen


def seed_database(root: Path, data_dir: str):
    script = """
    const db = require('./node/db');
    const { nowLocalParts } = require('./node/util');
    db.initDb();
    const conn = db.connect();
    const now = new Date();
    const todayParts = nowLocalParts(now);
    const yesterdayParts = nowLocalParts(new Date(now.getTime() - 86400000));
    const readings = [];
    for (let index = 1; index <= 35; index++) {
      const station = `Trạm ${String(index).padStart(2, '0')}`;
      for (const [dayStr, maxHour] of [[yesterdayParts.dateStr, 23], [todayParts.dateStr, todayParts.hour]]) {
        for (let hour = 0; hour <= maxHour; hour++) {
          if (hour === 4) continue;
          for (const metric of ['rain_mm', 'rain_counter_mm']) {
            readings.push({
              source: 'vrain',
              station,
              ts: `${dayStr} ${String(hour).padStart(2, '0')}:00`,
              metric,
              value: Number((((index + hour) % 8) * 1.3).toFixed(1)),
              value_text: null,
            });
          }
        }
      }
    }
    for (let hour = 0; hour <= todayParts.hour; hour++) {
      readings.push({
        source: 'buonkuop',
        station: 'BUÔN KUỐP',
        ts: `${todayParts.dateStr} ${String(hour).padStart(2, '0')}:00`,
        metric: 'water_level_m',
        value: Number((410 + hour * 0.1).toFixed(1)),
        value_text: null,
      });
    }
    db.upsertReadings(conn, readings);
    conn.run("UPDATE stations SET city='Đắk Lắk' WHERE source='vrain'");
    conn.run("UPDATE stations SET city='Gia Lai' WHERE station >= 'Trạm 21'");
    conn.run("UPDATE stations SET city='Đắk Lắk ' WHERE station='Trạm 35'");
    for (let index = 0; index < 32; index++) {
      const stamp = new Date(now.getTime() - (32 - index) * 3600000).toISOString().replace(/\\.\\d{3}Z$/, '+00:00');
      conn.run(
        'INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)',
        index % 2 ? 'vrain' : 'buonkuop',
        stamp,
        stamp,
        index % 7 === 0 ? 'error' : 'ok',
        index % 7 === 0 ? 0 : 70,
        index % 7 === 0 ? 'Lỗi kết nối thử nghiệm' : 'Đã lưu số liệu thử nghiệm'
      );
    }
    conn.close();
    """
    env = {**os.environ, "QUANTRAC_DATA": data_dir}
    subprocess.run(["node", "-e", script], cwd=root, env=env, check=True)


def main():
    from playwright.sync_api import sync_playwright
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    from monitoring_browser import check_monitoring, seed_kttv_catalog

    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="quantrac-node-browser-") as data_dir:
        seed_database(root, data_dir)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]

        env = {
            **os.environ,
            "QUANTRAC_DATA": data_dir,
            "QUANTRAC_HOST": "127.0.0.1",
            "QUANTRAC_PORT": str(port),
            "SERVER_PORT": str(port),
            "QUANTRAC_USER": "",
            "QUANTRAC_PASS": "",
            "QUANTRAC_SCHEDULER": "false",
            "QUANTRAC_COLLECT_ON_START": "false",
            "VGTB_CONFIG": str(root / "tests/fixtures/vgtb/feeds.json"),
        }
        subprocess.run(["node", "node/collect.js", "--source", "vgtb"], cwd=root, env=env, check=True)
        seed_kttv_catalog(data_dir)
        proc = subprocess.Popen(
            ["node", "index.js"],
            cwd=root,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = monotonic() + 10
            ready = False
            while monotonic() < deadline:
                if proc.poll() is not None:
                    break
                try:
                    with urlopen(f"http://127.0.0.1:{port}/health", timeout=1) as resp:
                        if resp.status == 200 and json.loads(resp.read().decode())["ok"]:
                            ready = True
                            break
                except Exception:
                    sleep(0.05)
            assert ready, f"Node test server failed to start: {proc.stderr.read().decode()}"

            with sync_playwright() as playwright:
                executable = (
                    os.environ.get("CHROMIUM_PATH")
                    or shutil.which("chromium")
                    or shutil.which("chromium-browser")
                )
                options = {"headless": True, "args": ["--no-sandbox"]}
                if executable:
                    options["executable_path"] = executable
                browser = playwright.chromium.launch(**options)
                page = browser.new_page(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
                errors = []
                page.on("pageerror", lambda error: errors.append(str(error)))
                page.goto(f"http://127.0.0.1:{port}/")
                page.locator("#matrix-body tr").first.wait_for()
                page.locator("#auto-refresh").uncheck()
                assert page.locator("#matrix-body tr").count() == 25
                page.locator("#matrix-next").focus()
                page.keyboard.press("Enter")
                page.wait_for_function("document.querySelector('#matrix-page').textContent.includes('2')")
                assert page.evaluate("document.activeElement.id === 'matrix-next'"), "Keyboard pagination lost focus"
                page.locator("#matrix-prev").click()
                page.wait_for_function("document.querySelector('#matrix-page').textContent.includes('1')")
                page.locator("#filter-city").select_option("Đắk Lắk")
                page.locator("#filter-station").fill("Trạm 01")
                page.locator("#filter-metric").select_option("rain_mm")
                page.locator("#apply").click()
                page.wait_for_function("document.querySelectorAll('#matrix-body tr').length === 1")
                assert "Trạm 01" in page.locator("#matrix-body").inner_text()
                page.locator("#matrix-body .station-button").click()
                page.locator("#station-detail").wait_for(state="visible")
                assert page.locator("#series-chart svg").count() == 1
                page.locator("#series-details summary").click()
                assert page.locator("#series-body tr").count() >= 24
                page.keyboard.press("Escape")
                assert not page.locator("#station-dialog").is_visible()
                with page.expect_download() as download:
                    page.locator("#export").click()
                assert download.value.suggested_filename.endswith(".xlsx")
                assert download.value.failure() is None
                page.locator('[data-view="logs"]').click()
                page.locator("#logs-body tr").first.wait_for()
                assert page.locator("#logs-body tr").count() == 20
                page.locator("#log-status").select_option("error")
                page.wait_for_function(
                    "document.querySelectorAll('#logs-body tr').length > 0 && document.querySelectorAll('#logs-body tr').length < 20"
                )
                page.locator('[data-view="data"]').click()
                page.route(
                    "**/api/matrix*",
                    lambda route: route.fulfill(
                        status=503,
                        content_type="application/json",
                        body='{"detail":"Nguồn thử nghiệm đang tạm ngưng"}',
                    ),
                )
                page.locator("#refresh").click()
                page.locator("#matrix-notice").wait_for(state="visible")
                page.unroute("**/api/matrix*")
                page.locator("#refresh").click()
                page.locator("#matrix-notice").wait_for(state="hidden")
                page.locator("#filter-station").fill("Trạm không tồn tại")
                page.locator("#apply").click()
                page.locator("#matrix-state").wait_for(state="visible")
                assert not page.locator("#matrix-scroll").is_visible()
                page.locator("#filter-station").fill("")
                page.locator("#apply").click()
                page.locator("#matrix-scroll").wait_for(state="visible")
                trailing_city = page.locator('#filter-city option[value="Đắk Lắk "]').element_handle()
                page.locator("#filter-city").select_option(element=trailing_city)
                assert page.locator("#filter-city").input_value() == "Đắk Lắk "
                with page.expect_response(lambda response: "/api/matrix?" in response.url) as city_response:
                    page.locator("#apply").click()
                assert city_response.value.json()["total_groups"] == 1
                page.wait_for_function("document.querySelectorAll('#matrix-body tr').length === 1")
                assert "Trạm 35" in page.locator("#matrix-body").inner_text()
                page.route(
                    "**/api/filters*",
                    lambda route: route.fulfill(
                        status=503,
                        content_type="application/json",
                        body='{"detail":"Lỗi lựa chọn thử nghiệm"}',
                    ),
                )
                page.locator("#filter-source").select_option("buonkuop")
                page.locator("#filters-notice").wait_for(state="visible")
                assert page.locator("#filter-city").is_disabled()
                assert page.locator("#filter-metric").is_disabled()
                assert page.locator("#filter-metric option").count() == 1
                page.unroute("**/api/filters*")
                page.locator("#filter-source").select_option("vrain")
                page.locator("#filter-city").select_option("Đắk Lắk")
                page.locator("#apply").click()
                page.locator("#matrix-body tr").first.wait_for()
                shots = Path(tempfile.mkdtemp(prefix="quantrac-node-screenshots-"))
                for width, height in [(1440, 1000), (1024, 768), (768, 1024), (390, 844)]:
                    page.set_viewport_size({"width": width, "height": height})
                    page.screenshot(path=str(shots / f"{width}.png"), full_page=True)
                    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), f"Page overflow at {width}px"
                    assert (
                        page.locator("#matrix-body .sticky-chart").first.evaluate("el => getComputedStyle(el).position")
                        == "sticky"
                    )
                check_monitoring(page, shots)
                assert errors == [], errors
                print(
                    f"Browser checks passed: filters, pagination, charts, Excel, logs, errors, empty state, responsive 1440/1024/768/390. Screenshots: {shots}"
                )
                browser.close()
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    main()
