"""Authenticated monitoring API and the local dashboard assets."""
import logging
import secrets
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.staticfiles import StaticFiles

from . import config, queries
from .db import connect, init_db
from .excel import build_workbook
from .metrics import METRIC_LABELS, METRIC_UNITS, SOURCE_LABELS
from .util import date_range, now_local

STATIC_DIR = Path(__file__).parent / 'static'
security = HTTPBasic(auto_error=False)


class TemporaryExportResponse(FileResponse):
    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            Path(self.path).unlink(missing_ok=True)


@asynccontextmanager
async def lifespan(app):
    init_db()
    yield


app = FastAPI(title='Quan trắc - dữ liệu theo giờ', docs_url='/api/docs', redoc_url=None, lifespan=lifespan)
app.mount('/static', StaticFiles(directory=STATIC_DIR, check_dir=False), name='static')


def auth(creds: HTTPBasicCredentials | None = Depends(security)):
    if not (config.WEB_USER and config.WEB_PASS):
        return True
    ok_user = creds is not None and secrets.compare_digest(creds.username.encode(), config.WEB_USER.encode())
    ok_pass = creds is not None and secrets.compare_digest(creds.password.encode(), config.WEB_PASS.encode())
    if not (ok_user and ok_pass):
        raise HTTPException(status_code=401, detail='Cần đăng nhập', headers={'WWW-Authenticate': 'Basic'})
    return True


def database():
    # FastAPI may enter/exit a sync dependency on different worker threads.
    conn = connect(check_same_thread=False)
    try:
        # Counts and paginated rows share one read snapshot during concurrent collection.
        conn.execute('BEGIN')
        yield conn
    finally:
        conn.close()


def valid_source(source):
    if source and source not in SOURCE_LABELS:
        raise HTTPException(status_code=400, detail='Nguồn không hợp lệ')
    return source or None


def valid_metric(metric):
    if metric and metric not in METRIC_LABELS:
        raise HTTPException(status_code=400, detail='Chỉ số không hợp lệ')
    return metric or None


def filters(
    source: str | None = None,
    start: str | None = Query(None, alias='from'),
    end: str | None = Query(None, alias='to'),
    station: str | None = Query(None, max_length=200),
    city: str | None = Query(None, max_length=200),
    metric: str | None = None,
):
    valid_source(source)
    valid_metric(metric)
    try:
        start, end = date_range(start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return queries.Filters(start, end, source or None, city or None, station or None, metric or None)


@app.get('/health')
def health():
    return {'ok': True, 'time': now_local().isoformat(timespec='seconds')}


@app.get('/api/summary', dependencies=[Depends(auth)])
def summary(conn=Depends(database)):
    return queries.summary(conn)


@app.get('/api/rows', dependencies=[Depends(auth)])
def rows(f: queries.Filters = Depends(filters), limit: int = Query(300, ge=1, le=50000),
         offset: int = Query(0, ge=0, le=2**63-1), conn=Depends(database)):
    return queries.reading_page(conn, f, limit, offset)


@app.get('/api/matrix', dependencies=[Depends(auth)])
def matrix(f: queries.Filters = Depends(filters), page: int = Query(1, ge=1, le=10**9),
           page_size: int = Query(25, ge=1, le=100), conn=Depends(database)):
    return queries.matrix(conn, f, page, page_size)


@app.get('/api/series', dependencies=[Depends(auth)])
def series(station_id: int = Query(..., ge=1, le=2**63-1), metric: str = 'rain_mm',
           start: str | None = Query(None, alias='from'), end: str | None = Query(None, alias='to'),
           conn=Depends(database)):
    valid_metric(metric)
    try:
        start, end = date_range(start, end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    result = queries.series(conn, station_id, metric, start, end)
    if result is None:
        raise HTTPException(status_code=404, detail='Không tìm thấy trạm')
    return result


@app.get('/api/stations', dependencies=[Depends(auth)])
def stations(source: str | None = None, city: str | None = Query(None, max_length=200),
             q: str | None = Query(None, max_length=200), limit: int = Query(200, ge=1, le=500),
             conn=Depends(database)):
    valid_source(source)
    sql, params = 'SELECT id,source,station,city FROM stations WHERE 1=1', []
    for field, value in [('source', source), ('city', city)]:
        if value:
            sql += f' AND {field}=?'
            params.append(value)
    if q:
        sql += " AND station LIKE ? ESCAPE '\\'"
        params.append(queries.like_pattern(q))
    sql += ' ORDER BY source,city COLLATE VI,station COLLATE VI LIMIT ?'
    return [dict(r) for r in conn.execute(sql, [*params, limit])]


@app.get('/api/filters', dependencies=[Depends(auth)])
def filter_options(source: str | None = None, city: str | None = Query(None, max_length=200),
                   conn=Depends(database)):
    valid_source(source)
    where, params = '1=1', []
    if source:
        where += ' AND s.source=?'
        params.append(source)
    cities = [r[0] for r in conn.execute(
        f"SELECT DISTINCT s.city FROM stations s WHERE {where} AND s.city IS NOT NULL AND s.city!='' ORDER BY s.city COLLATE VI", params)]
    if city:
        where += ' AND s.city=?'
        params.append(city)
    # Source capabilities remain available before collection; city narrows to its known sources.
    sources = {source} if source else set(SOURCE_LABELS)
    if city:
        sources = {r[0] for r in conn.execute(f'SELECT DISTINCT s.source FROM stations s WHERE {where}', params)}
    ids = [m for m in METRIC_LABELS if ('vrain' if m.startswith('rain_') else 'buonkuop') in sources]
    return {'cities': cities, 'metrics': [dict(id=m, label=METRIC_LABELS[m], unit=METRIC_UNITS[m]) for m in ids]}


@app.get('/api/runs', dependencies=[Depends(auth)])
def runs(source: str | None = None, status: str | None = None, page: int = Query(1, ge=1, le=10**9),
         page_size: int = Query(20, ge=1, le=100), conn=Depends(database)):
    valid_source(source)
    if status and status not in ('ok', 'error', 'running'):
        raise HTTPException(status_code=400, detail='Trạng thái không hợp lệ')
    where, params = '1=1', []
    for field, value in [('source', source), ('status', status)]:
        if value:
            where += f' AND {field}=?'
            params.append(value)
    total = conn.execute(f'SELECT COUNT(*) FROM runs WHERE {where}', params).fetchone()[0]
    result = conn.execute(f'SELECT * FROM runs WHERE {where} ORDER BY id DESC LIMIT ? OFFSET ?',
        [*params, page_size, (page - 1) * page_size])
    return dict(runs=[dict(r) for r in result], total=total, page=page, page_size=page_size)


@app.get('/export.xlsx', dependencies=[Depends(auth)])
def export(f: queries.Filters = Depends(filters)):
    try:
        path, counts = build_workbook([f.source] if f.source else None, f.start, f.end,
            f.station, city=f.city, metric=f.metric)
    except Exception as exc:
        logging.getLogger(__name__).exception('Excel export failed')
        raise HTTPException(status_code=500, detail='Không tạo được Excel. Hãy thử khoảng ngày ngắn hơn hoặc thử lại.') from exc
    return TemporaryExportResponse(path, filename=f'quantrac_{f.start}_{f.end}.xlsx',
        media_type='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        headers={'X-Rows': str(sum(counts.values())), 'Cache-Control': 'no-store'})


@app.get('/', dependencies=[Depends(auth)])
def index():
    return FileResponse(STATIC_DIR / 'index.html', media_type='text/html', headers={'Cache-Control': 'no-cache'})


if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host=config.WEB_HOST, port=config.WEB_PORT)
