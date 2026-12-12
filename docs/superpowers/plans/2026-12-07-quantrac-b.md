# Quan trac B Implementation Plan

**Goal:** Deliver the approved option B: reliable collection, SQL pagination, usable monitoring UI, station charts, collection logs and filtered Excel.

**Architecture:** Keep FastAPI, SQLite and vanilla HTML/CSS/JavaScript. Use a query module shared by API filtering, and separate static UI files. No map or configurable threshold alerts (option C).

**Spec:** The user-approved option B in the conversation, 2026-12-07.

## Constraints

- Preserve stored observations and the exact :00 KTTV display rule; Excel includes raw quarter-hour observations.
- All dates and displayed times use Asia/Ho_Chi_Minh.
- Never silently truncate results; paginate station/metric groups and bound interactive requests to 31 days.
- Keep authentication and existing API routes; add matrix, filters, series and runs endpoints.
- Use temporary databases in tests, never production collectors or live services.
- This source directory has no Git repository; edit in place, no worktree/commit operations.
- Independent workers own distinct files; integration and review happen in the controller.

## API contract

Common filters: `from`, `to` (inclusive ISO dates, default today), `source`, `city`, `station` (name substring), `metric` (stable code).

- `GET /api/matrix`: plus `page=1`, `page_size=25` (max 100). Returns `{groups, times, total_groups, total_readings, page, page_size, from, to, display_note}`. Each group: `{station_id, station, source, city, metric, metric_label, unit, values}`; values maps timestamp `YYYY-MM-DD HH:MM` to `{value, text}`. Null is unknown, zero is a valid value. `times` includes hourly slots and any non-KTTV quarter-hour timestamps in the current page.
- `GET /api/filters?source=&city=`: `{cities: [string], metrics: [{id,label,unit}]}`.
- `GET /api/stations?source=&city=&q=&limit=200`: list of `{id,source,station,city}`; limit max 500.
- `GET /api/series?station_id=&metric=&from=&to=`: `{station: {id,station,source,city}, metric, metric_label, unit, points: [{ts,value,text}], from,to}`; display rule applies. Missing hourly slots are null, never zero.
- `GET /api/summary`: existing source keys `vrain`, `buonkuop` with `{label,rows,stations,last_ts,first_ts,status,last_run,last_success,age_minutes}`; status is `ok`, `stale`, `error`, `running`, or `empty`. Top-level `now` is timezone-aware, `timezone`, `runs` and `today` are present.
- `GET /api/runs?source=&status=&page=1&page_size=20`: `{runs:[{id,source,started_at,finished_at,status,rows,message}],total,page,page_size}`. ISO run times retain timezone for browser formatting.
- `GET /export.xlsx`: common filters, includes raw observations; web defaults match matrix dates. `build_workbook` keeps positional arguments and adds keyword-only `city=None, metric=None`.

## Task 1: Collector correctness

Files: `app/collectors/vrain.py`, `app/db.py`, `tests/test_vrain_collect.py`.

- [x] Add integration tests for repeated same-hour collection, reset, gap, next hour, new station and initial province filtering.
- [x] Run tests and confirm original failures.
- [x] Preserve each hour's opening baseline separately from latest counter; use an additive schema migration and atomic collection writes.
- [x] Refresh metadata before province filtering; separate metadata age from observation age.
- [x] Run collector and existing tests.

## Task 2: Query/API

Files: `app/queries.py`, `app/web.py`, `app/util.py`, `app/db.py`, `tests/conftest.py`, `tests/test_web.py`.

- [x] Test date/source/metric validation, full group pagination, filters, :00 display, missing series data, independent source health and runs pagination.
- [x] SQL predicates and count/limit queries, indexed station/metric/time reads; keep legacy rows API.
- [x] Serve static HTML/CSS/JS, use lifespan startup, protect data routes, remove temporary web export files after sending.
- [x] Verify with isolated TestClient tests.

## Task 3: Excel

Files: `app/excel.py`, `app/export_daily.py`, `tests/test_excel_workbook.py`.

- [x] Test actual workbook cells, filter parity, null versus zero, quarter-hour preservation, unique files and column splitting.
- [x] Stream each station/metric group, split timestamp columns within Excel's 16,384-column limit, keep source sheet names and metadata.
- [x] Use unique temporary export paths and Vietnamese local dates; preserve daily output paths.

## Task 4: GUI

Files: `app/static/index.html`, `app/static/app.css`, `app/static/app.js`, optional local fonts/icons.

- [x] Build a light blue/slate monitoring dashboard with separate data and logs views, per-source statuses and meaningful empty/error/loading states.
- [x] Filters and date presets, applied filter state, group pagination and a 24-column time window with navigation; fixed identification columns.
- [x] Station detail dialog with local SVG bar/line chart, unit labels, gaps, keyboard access and tabular alternative.
- [x] Cancel stale requests, refresh visible data and status every 60 seconds with pause control, stop when tab hidden.
- [x] Excel uses applied filters and reports download errors.
- [x] Check desktop and mobile layout plus filter, pagination, chart, logs and error interactions in headless Chromium.

## Task 5: Integration and handoff

- [x] Run complete Python suite and JavaScript syntax checks.
- [x] Inspect screenshots and keyboard/mobile behavior with synthetic data; benchmark a generated large database and record dataset size and timing.
- [x] Review the combined implementation and resolve material findings.
- [x] Update README with filters, limits, source states, export semantics and verification commands.
