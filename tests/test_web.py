from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from app import config
from app.db import set_station_profiles, upsert_readings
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


def test_kttv_prioritizes_water_levels_before_pagination(client, db_conn):
    upsert_readings(db_conn, [
        dict(source='vrain', station=f'Rain {n}', metric='rain_mm', ts='2026-12-07 08:00', value=2, value_text=None)
        for n in range(30)
    ] + [dict(source='vgtb', station='kttv/71521', metric='water_level_m', ts='2026-12-07 08:00',
              value=-0.25, value_text=None)])
    set_station_profiles(db_conn, [('kttv', 'Cẩm Lệ', 'vgtb', 'kttv/71521')])
    db_conn.commit()
    query = 'from=2026-12-07&to=2026-12-07&category=kttv'
    matrix = client.get('/api/matrix?' + query + '&page_size=2').json()
    assert matrix['total_groups'] == 34
    assert {group['station'] for group in matrix['groups']} == {'Cẩm Lệ', 'TTV River'}
    rows = client.get('/api/rows?' + query + '&limit=3').json()['rows']
    assert [row['metric_code'] for row in rows] == ['water_level_m'] * 3
    assert all(row['ts'].endswith(':00') for row in rows)


def test_kttv_matrix_keeps_gauges_without_readings_in_range(client, db_conn):
    db_conn.executemany("INSERT INTO stations(source,station,uuid,city) VALUES ('vgtb',?,?,?)",
                        [('kttv/' + code, code, 'Hue' if code in 'AB' else 'Da Nang') for code in 'ABCD'])
    set_station_profiles(db_conn, [
        ('kttv', 'Trùng tên' if code in 'AB' else code, 'vgtb', 'kttv/' + code) for code in 'ABCD'
    ])
    upsert_readings(db_conn, [
        dict(source='vgtb', station='kttv/' + code, metric=metric, ts=f'2026-12-{day} 08:00', value=0, value_text=None)
        for code, metric, day in [('A', 'water_level_m', '06'), ('C', 'water_level_m', '07'), ('D', 'discharge_m3s', '07')]
    ])
    date = 'from=2026-12-07&to=2026-12-07'
    matrix = '/api/matrix?' + date + '&category=kttv'
    for mode in ('latest', 'history'):
        data = client.get(matrix + '&source=vgtb&metric=water_level_m&mode=' + mode).json()
        assert (data['total_groups'], data['total_readings']) == (3, 1)
        gauges = {g['uuid']: g for g in data['groups']}
        assert gauges['A']['station'] == gauges['B']['station'] == 'Trùng tên'
        assert gauges['A']['station_id'] != gauges['B']['station_id']
        assert gauges['A']['values'] == gauges['B']['values'] == {}
        assert gauges['C']['values']['2026-12-07 08:00']['value'] == 0
    assert client.get(matrix + '&city=Hue&station=ng+t').json()['total_groups'] == 2
    assert client.get(matrix + '&city=Hue&station=C').json()['total_groups'] == 0
    first = client.get(matrix + '&page_size=4').json()
    assert (first['total_groups'], first['total_readings']) == (7, 8)
    assert [g['metric'] for g in first['groups']] == ['water_level_m'] * 4
    second = client.get(matrix + '&page_size=4&page=2').json()
    assert [g['metric'] for g in second['groups']] == ['rain_mm', 'rain_mm', 'discharge_m3s']
    assert client.get(matrix + '&metric=rain_mm').json()['total_groups'] == 2
    assert client.get('/api/matrix?' + date + '&source=vgtb').json()['total_groups'] == 4
    assert client.get('/api/matrix?' + date).json()['total_groups'] == 5
    rows = client.get('/api/rows?' + date + '&source=vgtb&category=kttv').json()
    assert rows['total'] == rows['raw_total'] == 2


def test_vgtb_gauge_search_by_name_code_and_city_matches_across_views(client, db_conn):
    import io
    from openpyxl import load_workbook

    # The reservoir and rain station share location and code, but only the KTTV
    # station should match these terms through the broadened search.
    upsert_readings(db_conn, [
        dict(source='vgtb', station=category + '/71521', metric='water_level_m',
             ts='2026-12-07 08:00', value=0, value_text=None) for category in ('kttv', 'reservoir')
    ])
    set_station_profiles(db_conn, [(category, 'Cẩm Lệ', 'vgtb', category + '/71521') for category in ('kttv', 'reservoir')])
    db_conn.execute("UPDATE stations SET city='TP. Đà Nẵng', uuid='71521' WHERE source IN ('vrain', 'vgtb')")
    db_conn.commit()
    for term in ('cam le', '71521', 'da nang'):
        query = {'from': '2026-12-07', 'to': '2026-12-07', 'station': term}
        rows = client.get('/api/rows', params=query).json()
        assert rows['total'] == rows['raw_total'] == 1
        assert [(r['source'], r['category']) for r in rows['rows']] == [('vgtb', 'kttv')]
        for station_query in ({'q': term}, {'q': term, 'source': 'vgtb'}):
            stations = client.get('/api/stations', params=station_query).json()
            assert [s['category'] for s in stations] == ['kttv']
        assert client.get('/api/matrix', params=query).json()['total_groups'] == 1
        for category in ('', 'kttv', 'reservoir'):
            missing = client.get('/api/matrix', params={
                'category': category, 'from': '2026-12-08', 'to': '2026-12-08', 'station': term
            }).json()
            expected = [] if category == 'reservoir' else [('Cẩm Lệ', {})]
            assert [(g['station'], g['values']) for g in missing['groups']] == expected
            assert missing['total_readings'] == 0
        export = client.get('/export.xlsx', params=query)
        assert export.headers['X-Rows'] == '1'
        wb = load_workbook(io.BytesIO(export.content), read_only=True)
        try:
            assert [r[0] for r in list(wb['VGTB'].values)[1:]] == ['Cẩm Lệ']
        finally:
            wb.close()
    for term in ('%', '_'):
        assert client.get('/api/stations', params={'q': term}).json() == []


def test_vgtb_level_filter_and_latest_valid_level_independent_of_other_metrics(client, db_conn):
    fields = client.get('/api/filters?source=vgtb&category=kttv').json()
    assert [m['id'] for m in fields['metrics']] == ['water_level_m']
    upsert_readings(db_conn, [
        dict(source='vgtb', station=code, metric=metric, ts='2026-12-07 ' + stamp, value=value, value_text=None)
        for code, metric, stamp, value in [
            ('kttv/A', 'water_level_m', '08:00', 1.25), ('kttv/A', 'water_level_m', '09:00', 0),
            ('kttv/A', 'water_level_m', '10:00', None), ('kttv/A', 'discharge_m3s', '11:00', 12),
            ('kttv/B', 'discharge_m3s', '11:00', 4),
        ]
    ])
    set_station_profiles(db_conn, [('kttv', code, 'vgtb', 'kttv/' + code) for code in 'AB'])
    db_conn.commit()
    a, b = client.get('/api/stations?source=vgtb&category=kttv').json()
    assert a['last_ts'] == '2026-12-07 11:00'
    assert a['last_level_ts'] == '2026-12-07 09:00'
    assert a['last_level_m'] == 0
    assert b['last_level_m'] is None and b['last_level_ts'] is None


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


def test_series_uses_only_the_matching_gauge_water_level_threshold(client, db_conn):
    sites = [
        ('kttv/A', 'Thu Bồn', 1.75), ('kttv/B', 'Cẩm Lệ', 0),
        ('kttv/C', 'Thu Bồn', None), ('reservoir/A', 'Thu Bồn', 20),
    ]
    db_conn.executemany(
        "INSERT INTO stations(source,station,extra) VALUES ('vgtb',?,json_object('river',?,'bd1',?))", sites,
    )
    set_station_profiles(db_conn, [
        (key.split('/')[0], 'Trùng tên', 'vgtb', key) for key, _, _ in sites
    ])
    db_conn.commit()

    def station(key, metric='water_level_m'):
        sid = db_conn.execute('SELECT id FROM stations WHERE station=?', (key,)).fetchone()[0]
        return client.get('/api/series', params={'station_id': sid, 'metric': metric}).json()['station']

    gauge = station('kttv/A')
    assert (gauge['river'], gauge['bd1']) == ('Thu Bồn', 1.75)
    assert station('kttv/B')['bd1'] == 0
    assert station('kttv/C')['bd1'] is None
    assert station('kttv/A', 'discharge_m3s')['bd1'] is None
    assert station('reservoir/A')['bd1'] is None
    assert station('TTV River')['bd1'] is None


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
