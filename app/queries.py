"""Bounded SQL queries for the monitoring views."""
from dataclasses import dataclass
from datetime import datetime

from . import config
from .metrics import METRIC_UNITS, SOURCE_LABELS, metric_label
from .util import day_bounds, now_local, observation_ts as fmt_ts


@dataclass(frozen=True)
class Filters:
    start: str
    end: str
    source: str | None = None
    city: str | None = None
    station: str | None = None
    metric: str | None = None
    category: str | None = None


HOURLY = "NOT (s.source='buonkuop' AND lower(s.station) LIKE 'ttv %' AND r.ts % 3600 != 0)"
JOIN = "FROM readings r JOIN monitoring_stations s ON s.id=r.station_id"
ORDER = "CASE s.source WHEN 'vrain' THEN 0 ELSE 1 END, vi_sort(s.city), vi_sort(s.station), s.id, r.metric, r.ts"


def like_pattern(text):
    return '%' + text.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_') + '%'


def predicate(filters, *, display=True):
    clauses = ["r.ts BETWEEN ? AND ?"]
    params = list(day_bounds(filters.start, filters.end))
    for field in ('source', 'city', 'category'):
        value = getattr(filters, field)
        if value:
            clauses.append(f"s.{field}=?")
            params.append(value)
    if filters.station:
        clauses.append("s.station LIKE ? ESCAPE '\\'")
        params.append(like_pattern(filters.station))
    if filters.metric:
        clauses.append("r.metric=?")
        params.append(filters.metric)
    if display:
        clauses.append(HOURLY)
    return ' AND '.join(clauses), params


def display_note(filters):
    if filters.source in (None, 'buonkuop') and filters.category in (None, 'kttv'):
        return 'Trạm TTV của Buôn Kuốp chỉ hiện mẫu đúng :00. Excel giữ đầy đủ các mẫu gốc.'
    return ''


def matrix(conn, filters, page, page_size, *, latest=False):
    where, params = predicate(filters)
    grouped = f"{JOIN} WHERE {where} GROUP BY s.id,r.metric"
    counts = conn.execute(
        f"SELECT COUNT(*) groups, COALESCE(SUM(n),0) readings FROM (SELECT COUNT(*) n {grouped})", params
    ).fetchone()
    selected = conn.execute(
        f"SELECT s.id station_id,s.station,s.source,s.city,s.category,s.uuid,r.metric {grouped} "
        f"ORDER BY {ORDER} LIMIT ? OFFSET ?", [*params, page_size, (page - 1) * page_size],
    ).fetchall()
    lo, hi = day_bounds(filters.start, filters.end)
    times = set()
    if not latest and filters.source != 'vgtb' and filters.category != 'irrigation':
        times.update(fmt_ts(ts) for ts in range(lo, hi + 1, 3600))
    order = "DESC LIMIT 2" if latest else "ASC"
    groups = []
    for item in selected:
        group = dict(item)
        group['metric_label'] = metric_label(item['metric'])
        group['unit'] = METRIC_UNITS.get(item['metric'], '')
        values = conn.execute(
            f"SELECT r.ts,r.value,r.value_text {JOIN} WHERE r.station_id=? AND r.metric=? "
            f"AND r.ts BETWEEN ? AND ? AND {HOURLY} ORDER BY r.ts {order}",
            (item['station_id'], item['metric'], lo, hi),
        )
        group['values'] = {fmt_ts(r['ts']): {'value': r['value'], 'text': r['value_text']} for r in values}
        times.update(group['values'])
        groups.append(group)
    return dict(groups=groups, times=sorted(times), total_groups=counts['groups'],
        total_readings=counts['readings'], page=page, page_size=page_size,
        **{'from': filters.start, 'to': filters.end},
        display_note=display_note(filters))


def reading_page(conn, filters, limit, offset):
    where, params = predicate(filters)
    total = conn.execute(f"SELECT COUNT(*) {JOIN} WHERE {where}", params).fetchone()[0]
    raw_where, raw_params = predicate(filters, display=False)
    raw_total = conn.execute(f"SELECT COUNT(*) {JOIN} WHERE {raw_where}", raw_params).fetchone()[0]
    records = conn.execute(
        f"SELECT s.id station_id,s.source,s.station,s.city,s.category,s.uuid,r.ts,r.metric,r.value,r.value_text {JOIN} "
        f"WHERE {where} ORDER BY {ORDER} LIMIT ? OFFSET ?", [*params, limit, offset],
    )
    rows = [dict(station_id=r['station_id'], source=r['source'], station=r['station'], city=r['city'], category=r['category'], uuid=r['uuid'],
        ts=fmt_ts(r['ts']), metric=metric_label(r['metric']), metric_code=r['metric'],
        value=r['value'], text=r['value_text'], unit=METRIC_UNITS.get(r['metric'], '')) for r in records]
    return dict(rows=rows, total=total, raw_total=raw_total, limit=limit, offset=offset,
        display_note=display_note(filters))


def series(conn, station_id, metric, start, end):
    station = conn.execute('SELECT id,station,source,city,category,uuid FROM monitoring_stations WHERE id=?', (station_id,)).fetchone()
    if station is None:
        return None
    lo, hi = day_bounds(start, end)
    records = conn.execute(
        f"SELECT r.ts,r.value,r.value_text {JOIN} WHERE s.id=? AND r.metric=? "
        f"AND r.ts BETWEEN ? AND ? AND {HOURLY} ORDER BY r.ts", (station_id, metric, lo, hi),
    ).fetchall()
    values = {r['ts']: r for r in records}
    step = 900 if any(ts % 3600 for ts in values) else 3600
    times = sorted(values) if station['source'] == 'vgtb' else sorted(set(range(lo, hi + 1, step)) | set(values))
    points = [dict(ts=fmt_ts(ts), value=values[ts]['value'] if ts in values else None,
        text=values[ts]['value_text'] if ts in values else 'Chưa có số liệu') for ts in times]
    return dict(station=dict(station), metric=metric, metric_label=metric_label(metric),
        unit=METRIC_UNITS.get(metric, ''), points=points, **{'from': start, 'to': end})


def summary(conn):
    now = now_local()
    out = {'now': now.isoformat(timespec='seconds'), 'today': now.date().isoformat(), 'timezone': 'Asia/Ho_Chi_Minh'}
    for source, label in SOURCE_LABELS.items():
        totals = conn.execute(
            """SELECT COALESCE(SUM(n),0) n, SUM(CASE WHEN n>0 THEN 1 ELSE 0 END) stations,
                      MIN(first) first, MAX(last) last
               FROM (SELECT (SELECT COUNT(*) FROM readings r WHERE r.station_id=s.id) n,
                            (SELECT MIN(ts) FROM readings r WHERE r.station_id=s.id) first,
                            (SELECT MAX(ts) FROM readings r WHERE r.station_id=s.id) last
                     FROM stations s WHERE s.source=?)""", (source,),
        ).fetchone()
        last_run = conn.execute('SELECT * FROM runs WHERE source=? ORDER BY id DESC LIMIT 1', (source,)).fetchone()
        completed = last_run
        if last_run and last_run['status'] == 'running':
            completed = conn.execute(
                "SELECT * FROM runs WHERE source=? AND status IN ('ok','error') ORDER BY id DESC LIMIT 1",
                (source,),
            ).fetchone()
        success = conn.execute("SELECT finished_at FROM runs WHERE source=? AND status='ok' ORDER BY id DESC LIMIT 1", (source,)).fetchone()
        age = max(0, int((now.timestamp() - totals['last']) / 60)) if totals['last'] is not None else None
        status = 'empty' if age is None else ('stale' if age > 120 else 'ok')
        if source == 'vgtb' and not config.VGTB_CONFIG and last_run is None and age is None:
            status = 'unconfigured'
        if last_run and last_run['status'] == 'error':
            status = 'error'
        elif last_run and last_run['status'] == 'running':
            try:
                running_age = (now - datetime.fromisoformat(last_run['started_at'])).total_seconds()
                status = 'running' if running_age < 900 else 'stale'
            except (TypeError, ValueError):
                status = 'stale'
        out[source] = dict(label=label, rows=totals['n'], stations=totals['stations'] or 0,
            first_ts=fmt_ts(totals['first']) if totals['first'] is not None else None,
            last_ts=fmt_ts(totals['last']) if totals['last'] is not None else None,
            age_minutes=age, status=status, last_run=dict(last_run) if last_run else None,
            active_error=dict(completed) if completed and completed['status'] == 'error' else None,
            last_success=success['finished_at'] if success else None)
    out['runs'] = [dict(r) for r in conn.execute('SELECT * FROM runs ORDER BY id DESC LIMIT 12')]
    return out
