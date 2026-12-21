"""Optional real-browser integration check. Uses synthetic data and an ephemeral local server.

Run: uv run --with-requirements requirements-dev.txt --with playwright python tests/browser_smoke.py
CHROMIUM_PATH can point to an installed Chromium. No browser download is required.
"""
import os
from pathlib import Path
import shutil
import socket
import sys
import tempfile
from threading import Thread
from time import monotonic, sleep

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main():
    from playwright.sync_api import sync_playwright

    with tempfile.TemporaryDirectory(prefix='quantrac-browser-') as data:
        os.environ['QUANTRAC_DATA'] = data
        os.environ['QUANTRAC_USER'] = ''
        os.environ['QUANTRAC_PASS'] = ''
        os.environ['VGTB_CONFIG'] = str(Path(__file__).parent / 'fixtures/vgtb/feeds.json')
        from app.collectors import vgtb
        from monitoring_browser import check_monitoring, seed_kttv_catalog
        from datetime import timedelta
        import uvicorn
        from app.db import init_db, connect, upsert_readings
        from app.util import now_local
        from app.web import app

        init_db()
        now = now_local()
        today = now.date()
        conn = connect()
        readings = []
        for index in range(1, 36):
            for day in (today - timedelta(days=1), today):
                for hour in range(24 if day != today else now.hour + 1):
                    if hour == 4:
                        continue
                    for metric in ('rain_mm', 'rain_counter_mm'):
                        readings.append(dict(source='vrain', station=f'Trạm {index:02}',
                            ts=f'{day.isoformat()} {hour:02}:00', metric=metric,
                            value=round(((index + hour) % 8) * 1.3, 1), value_text=None))
        for hour in range(now.hour + 1):
            readings.append(dict(source='buonkuop', station='BUÔN KUỐP',
                ts=f'{today.isoformat()} {hour:02}:00', metric='water_level_m',
                value=410 + hour * .1, value_text=None))
        upsert_readings(conn, readings)
        conn.execute("UPDATE stations SET city='Đắk Lắk' WHERE source='vrain'")
        conn.execute("UPDATE stations SET city='Gia Lai' WHERE station >= 'Trạm 21'")
        conn.execute("UPDATE stations SET city='Đắk Lắk ' WHERE station='Trạm 35'")
        for index in range(32):
            stamp = (now - timedelta(hours=32-index)).isoformat()
            conn.execute('INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)',
                ('vrain' if index % 2 else 'buonkuop', stamp, stamp, 'error' if index % 7 == 0 else 'ok',
                 0 if index % 7 == 0 else 70, 'Lỗi kết nối thử nghiệm' if index % 7 == 0 else 'Đã lưu số liệu thử nghiệm'))
        conn.commit()
        vgtb.collect(conn)
        conn.close()
        seed_kttv_catalog(data)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port, log_level='error'))
        thread = Thread(target=server.run, daemon=True)
        thread.start()
        deadline = monotonic() + 10
        while not server.started and monotonic() < deadline:
            sleep(.05)
        assert server.started, 'Test server failed to start'
        try:
            with sync_playwright() as playwright:
                executable = os.environ.get('CHROMIUM_PATH') or shutil.which('chromium') or shutil.which('chromium-browser')
                options = {'headless': True, 'args': ['--no-sandbox']}
                if executable:
                    options['executable_path'] = executable
                browser = playwright.chromium.launch(**options)
                page = browser.new_page(viewport={'width': 1440, 'height': 1000}, device_scale_factor=1)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                page.goto(f'http://127.0.0.1:{port}/')
                page.locator('#matrix-body tr').first.wait_for()
                page.locator('#auto-refresh').uncheck()
                assert page.locator('#matrix-body tr').count() == 25
                page.locator('#matrix-next').focus()
                page.keyboard.press('Enter')
                page.wait_for_function("document.querySelector('#matrix-page').textContent.includes('2')")
                assert page.evaluate("document.activeElement.id === 'matrix-next'"), 'Keyboard pagination lost focus'
                page.locator('#matrix-prev').click()
                page.wait_for_function("document.querySelector('#matrix-page').textContent.includes('1')")
                page.locator('#filter-city').select_option('Đắk Lắk')
                page.locator('#filter-station').fill('Trạm 01')
                page.locator('#filter-metric').select_option('rain_mm')
                page.locator('#apply').click()
                page.wait_for_function("document.querySelectorAll('#matrix-body tr').length === 1")
                assert 'Trạm 01' in page.locator('#matrix-body').inner_text()
                page.locator('#matrix-body .station-button').click()
                page.locator('#station-detail').wait_for(state='visible')
                assert page.locator('#series-chart svg').count() == 1
                page.locator('#series-details summary').click()
                assert page.locator('#series-body tr').count() >= 24
                page.keyboard.press('Escape')
                assert not page.locator('#station-dialog').is_visible()
                with page.expect_download() as download:
                    page.locator('#export').click()
                assert download.value.suggested_filename.endswith('.xlsx')
                assert download.value.failure() is None
                page.locator('[data-view="logs"]').click()
                page.locator('#logs-body tr').first.wait_for()
                assert page.locator('#logs-body tr').count() == 20
                page.locator('#log-status').select_option('error')
                page.wait_for_function("document.querySelectorAll('#logs-body tr').length > 0 && document.querySelectorAll('#logs-body tr').length < 20")
                page.locator('[data-view="data"]').click()
                page.route('**/api/matrix*', lambda route: route.fulfill(status=503, content_type='application/json', body='{"detail":"Nguồn thử nghiệm đang tạm ngưng"}'))
                page.locator('#refresh').click()
                page.locator('#matrix-notice').wait_for(state='visible')
                page.unroute('**/api/matrix*')
                page.locator('#refresh').click()
                page.locator('#matrix-notice').wait_for(state='hidden')
                page.locator('#filter-station').fill('Trạm không tồn tại')
                page.locator('#apply').click()
                page.locator('#matrix-state').wait_for(state='visible')
                assert not page.locator('#matrix-scroll').is_visible()
                page.locator('#filter-station').fill('')
                page.locator('#apply').click()
                page.locator('#matrix-scroll').wait_for(state='visible')
                trailing_city = page.locator('#filter-city option[value="Đắk Lắk "]').element_handle()
                page.locator('#filter-city').select_option(element=trailing_city)
                assert page.locator('#filter-city').input_value() == 'Đắk Lắk '
                with page.expect_response(lambda response: '/api/matrix?' in response.url) as city_response:
                    page.locator('#apply').click()
                assert city_response.value.json()['total_groups'] == 1
                page.wait_for_function("document.querySelectorAll('#matrix-body tr').length === 1")
                assert 'Trạm 35' in page.locator('#matrix-body').inner_text()
                page.route('**/api/filters*', lambda route: route.fulfill(status=503, content_type='application/json', body='{"detail":"Lỗi lựa chọn thử nghiệm"}'))
                page.locator('#filter-source').select_option('buonkuop')
                page.locator('#filters-notice').wait_for(state='visible')
                assert page.locator('#filter-city').is_disabled()
                assert page.locator('#filter-metric').is_disabled()
                assert page.locator('#filter-metric option').count() == 1
                page.unroute('**/api/filters*')
                page.locator('#filter-source').select_option('vrain')
                page.locator('#filter-city').select_option('Đắk Lắk')
                page.locator('#apply').click()
                page.locator('#matrix-body tr').first.wait_for()
                shots = Path(tempfile.mkdtemp(prefix='quantrac-screenshots-'))
                for width, height in [(1440, 1000), (1024, 768), (768, 1024), (390, 844)]:
                    page.set_viewport_size({'width': width, 'height': height})
                    page.screenshot(path=str(shots / f'{width}.png'), full_page=True)
                    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'Page overflow at {width}px'
                    assert page.locator('#matrix-body .sticky-chart').first.evaluate("el => getComputedStyle(el).position") == 'sticky'
                check_monitoring(page, shots)
                assert errors == [], errors
                print(f'Browser checks passed: filters, pagination, charts, Excel, logs, errors, empty state, responsive 1440/1024/768/390. Screenshots: {shots}')
                browser.close()
        finally:
            server.should_exit = True
            thread.join(timeout=10)


if __name__ == '__main__':
    main()
