from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app import config
from app.db import upsert_readings
from app.util import now_local
from app.web import app


@pytest.fixture
def client(db_conn, monkeypatch):
    monkeypatch.setattr(config, "WEB_USER", "")
    monkeypatch.setattr(config, "WEB_PASS", "")
    readings = []
    for name, source, metric in [("Alpha", "vrain", "rain_mm"), ("Beta", "vrain", "rain_mm"),
                                 ("TTV River", "buonkuop", "water_level_m")]:
        for hour, value in [(8, 0), (10, 5)]:
            readings.append(dict(source=source, station=name, metric=metric,
                ts=f"2026-12-07 {hour:02}:00", value=value, value_text=None))
    readings.append(dict(source="buonkuop", station="TTV River", metric="water_level_m",
        ts="2026-12-07 08:15", value=999, value_text=None))
    upsert_readings(db_conn, readings)
    db_conn.execute("UPDATE stations SET city='Dak Lak' WHERE station='Alpha'")
    db_conn.execute("UPDATE stations SET city='Gia Lai' WHERE station='Beta'")
    db_conn.commit()
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client


@pytest.mark.parametrize("query", ["from=invalid", "from=2026-12-08&to=2026-12-07",
    "from=2026-01-01&to=2026-12-31", "from=0100-05-01&to=0100-05-01", "source=bad", "metric=bad", "page_size=101"])
def test_matrix_rejects_invalid_filters(client, query):
    assert client.get('/api/matrix?' + query).status_code in (400, 422)


def test_matrix_paginates_complete_station_series(client):
    result = client.get('/api/matrix?from=2026-12-07&to=2026-12-07&page_size=1').json()
    assert result['total_groups'] == 3
    assert result['total_readings'] == 6
    assert len(result['groups']) == 1
    assert result['groups'][0]['station'] == 'Alpha'
    assert len(result['groups'][0]['values']) == 2
    second = client.get('/api/matrix?from=2026-12-07&to=2026-12-07&page_size=1&page=2').json()
    assert second['groups'][0]['station'] == 'Beta'


def test_matrix_filters_and_preserves_zero(client):
    data = client.get('/api/matrix?from=2026-12-07&to=2026-12-07&city=Dak+Lak&metric=rain_mm').json()
    assert data['total_groups'] == 1
    assert data['groups'][0]['values']['2026-12-07 08:00']['value'] == 0
    assert '2026-12-07 09:00' in data['times']


def test_legacy_rows_filters_exact_hour_in_sql(client):
    data = client.get('/api/rows?from=2026-12-07&to=2026-12-07&source=buonkuop&limit=1&offset=1').json()
    assert data['total'] == 2
    assert data['raw_total'] == 3
    assert len(data['rows']) == 1
    assert data['rows'][0]['ts'] == '2026-12-07 10:00'


def test_series_represents_gap_as_null(client, db_conn):
    sid = db_conn.execute("SELECT id FROM stations WHERE station='Alpha'").fetchone()[0]
    response = client.get(f'/api/series?station_id={sid}&metric=rain_mm&from=2026-12-07&to=2026-12-07')
    assert response.status_code == 200
    points = {p['ts']: p['value'] for p in response.json()['points']}
    assert points['2026-12-07 08:00'] == 0
    assert points['2026-12-07 09:00'] is None
    assert points['2026-12-07 10:00'] == 5


def test_station_and_filter_options_follow_city_and_source(client):
    rows = client.get('/api/stations?source=vrain&city=Dak+Lak').json()
    assert [r['station'] for r in rows] == ['Alpha']
    filters = client.get('/api/filters?source=vrain').json()
    assert filters['cities'] == ['Dak Lak', 'Gia Lai']
    assert any(m['id'] == 'rain_mm' for m in filters['metrics'])


def test_summary_tracks_error_for_each_source(client, db_conn):
    now = now_local().isoformat()
    db_conn.execute("INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)",
        ('vrain', now, now, 'error', 0, 'network error'))
    db_conn.execute("INSERT INTO runs(source,started_at,finished_at,status,rows,message) VALUES(?,?,?,?,?,?)",
        ('buonkuop', now, now, 'ok', 1, 'saved'))
    db_conn.commit()
    data = client.get('/api/summary').json()
    assert data['vrain']['status'] == 'error'
    assert data['buonkuop']['last_success'] == now
    assert data['timezone'] == 'Asia/Ho_Chi_Minh'
    assert data['today'] == now_local().date().isoformat()


def test_runs_paginate_and_filter(client, db_conn):
    for source in ['vrain', 'buonkuop', 'vrain']:
        db_conn.execute("INSERT INTO runs(source,status,rows,message) VALUES(?,'ok',1,'saved')", (source,))
    db_conn.commit()
    data = client.get('/api/runs?source=vrain&page_size=1&page=2').json()
    assert data['total'] == 2
    assert len(data['runs']) == 1
    assert data['runs'][0]['source'] == 'vrain'


def test_auth_protects_new_data_routes(client, monkeypatch):
    monkeypatch.setattr(config, 'WEB_USER', 'viewer')
    monkeypatch.setattr(config, 'WEB_PASS', 'test-password')
    for route in ['/api/matrix', '/api/series?station_id=1&metric=rain_mm', '/api/runs', '/api/filters']:
        assert client.get(route).status_code == 401
    assert client.get('/api/filters', auth=('viewer', 'test-password')).status_code == 200


def test_home_uses_separate_static_assets(client):
    response = client.get('/')
    assert response.status_code == 200
    assert '/static/app.css' in response.text
    assert '/static/app.js' in response.text


def test_parallel_dashboard_requests_use_request_local_connections(client):
    routes = ['/api/summary', '/api/matrix', '/api/runs', '/api/filters'] * 5
    with ThreadPoolExecutor(max_workers=10) as pool:
        statuses = list(pool.map(lambda path: client.get(path).status_code, routes))
    assert statuses == [200] * len(routes)


def test_export_matches_filters_and_removes_temporary_file(client, tmp_path, monkeypatch):
    import io
    from openpyxl import load_workbook
    from app import excel

    monkeypatch.setattr(excel, 'EXPORT_DIR', tmp_path / 'exports')
    response = client.get('/export.xlsx?from=2026-12-07&to=2026-12-07&city=Dak+Lak&metric=rain_mm')
    assert response.status_code == 200
    workbook = load_workbook(io.BytesIO(response.content), read_only=True)
    rows = list(workbook['Vrain'].values)
    assert [row[0] for row in rows[1:]] == ['Alpha']
    assert list((tmp_path / 'exports').iterdir()) == []
    workbook.close()


def test_city_limits_available_metric_choices(client):
    result = client.get('/api/filters?city=Dak+Lak').json()
    assert {m['id'] for m in result['metrics']} == {'rain_mm', 'rain_counter_mm'}


def test_maximum_valid_date_does_not_overflow(client):
    response = client.get('/api/matrix?from=9999-12-31&to=9999-12-31')
    assert response.status_code == 200
    assert response.json()['total_groups'] == 0


def test_first_counter_capture_has_a_latest_timestamp(client, db_conn):
    db_conn.execute("DELETE FROM readings WHERE station_id IN (SELECT id FROM stations WHERE source='vrain')")
    stamp = now_local().strftime('%Y-%m-%d %H:00')
    upsert_readings(db_conn, [dict(source='vrain',station='Alpha',ts=stamp,
        metric='rain_counter_mm',value=15,value_text=None)])
    data = client.get('/api/summary').json()['vrain']
    assert data['last_ts'] == stamp
    assert data['status'] == 'ok'


@pytest.mark.parametrize('failure', ['range', 'disconnect'])
def test_export_cleanup_covers_failed_transfer(db_conn, tmp_path, monkeypatch, failure):
    import asyncio
    from app import excel, queries, web

    monkeypatch.setattr(excel, 'EXPORT_DIR', tmp_path / 'exports')
    response = web.export(queries.Filters('2026-12-07', '2026-12-07'))
    path = response.path
    scope = {'type': 'http', 'method': 'GET', 'headers': [(b'range', b'bytes=99999999-')] if failure == 'range' else []}

    async def receive():
        return {'type': 'http.disconnect'}

    async def send(message):
        if failure == 'disconnect':
            raise RuntimeError('connection lost')

    if failure == 'disconnect':
        with pytest.raises(RuntimeError, match='connection lost'):
            asyncio.run(response(scope, receive, send))
    else:
        asyncio.run(response(scope, receive, send))
    assert not path.exists()
