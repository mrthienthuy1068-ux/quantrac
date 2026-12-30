# Hydrology and reservoir monitoring

[Tiếng Việt](README.md) · **English**

Track rainfall, water levels and reservoir operations using data from Vrain, Buôn Kuốp and Vu Gia – Thu Bồn (VGTB). Browse readings on the web, export them to Excel and receive alerts when a source fails.

Install **one** of the two versions. Both use the same [web dashboard](app/static/), provide the same monitoring API and create the SQLite database at `data/quantrac.db` on first startup. Vrain needs an initial counter reading before it can calculate hourly rainfall.

| Where you run the app | Installation guide | Collection schedule |
| --- | --- | --- |
| Linux server or VPS | [A · Python on Linux](#python-on-linux) | `systemd` timers |
| BotKeep Cloud or a machine with Node.js | [B · Node.js and BotKeep Cloud](#nodejs-and-botkeep-cloud) | Built into the app |

[Alerts](#dashboard-and-email-alerts) · [VGTB API](#vgtb-api) · [Dashboard](#using-the-dashboard) · [Excel](#data-and-excel-exports) · [Tests](#running-the-tests)

The host needs outbound access to `data.vrain.vn` (443), `buonkuop.vn` (2016) and `vgtb.thientaivietnam.com` (443). For a private repository, use a GitHub account with read access.

## Python on Linux

### 1. Clone the repository and install dependencies

Use Python 3.11 or later with `venv`, CA certificates and time zone data. On Debian and Ubuntu, the packages are `python3`, `python3-venv`, `ca-certificates` and `tzdata`. Skip the `git clone` line if you already have the repository at `~/quantrac`.

```bash
git clone https://github.com/mrthienthuy1068-ux/quantrac.git ~/quantrac
cd ~/quantrac
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

### 2. Start the web server

```bash
cd ~/quantrac
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m uvicorn app.web:app --host 127.0.0.1 --port 8088
```

In a second terminal on the server, run `curl -fsS http://127.0.0.1:8088/health` to check that the server is responding. If you use a VPS, open an SSH tunnel from your computer. Replace `user@server` with your SSH username and VPS address.

```bash
ssh -N -L 8088:127.0.0.1:8088 user@server
```

Open the [dashboard](http://127.0.0.1:8088/). Uvicorn serves the web app only. To populate the dashboard, run a collection on the server or enable the timers in step 3.

```bash
cd ~/quantrac
.venv/bin/python -m app.collect
.venv/bin/python -m app.collect --source vrain   # collect from one source
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m app.export_daily  # export yesterday's data to data/excel/
```

### 3. Schedule collection and exports with systemd (optional)

Stop the test server with `Ctrl+C` to free port 8088. If you have never started the web server or collected data, you can initialize the database by running `.venv/bin/python -c 'from app.db import init_db; init_db()'` in `~/quantrac`.

The [systemd units](systemd/) assume an installation in `~/quantrac`. For a different location, update `WorkingDirectory` and `ExecStart` in each service and `EnvironmentFile` in the web and collection services. The daily export service does not read `web.env`. If you change `QUANTRAC_DATA`, set the same path in the export service. Check for existing units before running `install` to avoid overwriting custom settings.

To enable HTTP Basic authentication, create `~/quantrac/web.env` with permissions `0600` and set both `QUANTRAC_USER` and `QUANTRAC_PASS`. The web service listens on `127.0.0.1` by default. For remote access, protect your credentials with an SSH tunnel or an HTTPS reverse proxy.

```bash
cd ~/quantrac
install -d ~/.config/systemd/user
install -m 644 systemd/*.service systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now quantrac-web.service quantrac-collect.timer quantrac-daily-export.timer
systemctl --user is-active quantrac-web.service
systemctl --user list-timers 'quantrac-*'
```

The timers run at minute `05` of each hour for collection and at `00:15` for the daily export, both in Vietnam time. To start services after a reboot before anyone signs in, an administrator can enable `loginctl enable-linger "$USER"` for the account running the app.

---

## Node.js and BotKeep Cloud

The minimum Node.js version is 20. Use **Node.js 22.13 or later, or 24 LTS** for built-in `node:sqlite` support. The app falls back to `better-sqlite3` if that module is unavailable. The built-in scheduler uses `node-cron` and Vietnam time (`Asia/Ho_Chi_Minh`).

### 1. Deploy to BotKeep Cloud

1. On [BotKeep Cloud](https://botkeep.cloud/app), connect `mrthienthuy1068-ux/quantrac`, select the `main` branch and choose the **Node.js** runtime.
2. Set **Startup / Main file** to `index.js`. If BotKeep installs dependencies during the build, use `npm start` as the **Start command**. Otherwise use `npm install && npm start`.
3. In **Environment**, set both `QUANTRAC_USER` and `QUANTRAC_PASS` for an internet-facing deployment. Use HTTPS and store passwords and tokens as **Secrets**. Point `QUANTRAC_DATA` to persistent storage so readings and alert history survive redeployments.
4. Click **Save**, then **Restart**. Open **Nhật ký thu thập** (collection log) to check the first run. By default, the scheduler collects immediately on startup if the database has no readings. If it already contains readings, collection resumes at minute `05` of the hour.

### 2. Node.js environment variables

The app listens on `0.0.0.0` by default. It checks the port variables from left to right. See [email setup](#set-up-gmail-on-botkeep) for the SMTP settings.

| Variable | Default | Purpose |
| --- | --- | --- |
| `SERVER_PORT` / `PORT` / `QUANTRAC_PORT` | `8088` | HTTP port assigned by the platform or set manually |
| `QUANTRAC_HOST` | `0.0.0.0` | Listen address. Use `127.0.0.1` to restrict access to the local machine |
| `QUANTRAC_USER` | *unset* | HTTP Basic username. Set together with `QUANTRAC_PASS` |
| `QUANTRAC_PASS` | *unset* | HTTP Basic password |
| `BUONKUOP_URL` | `https://buonkuop.vn:2016/pclb/quantrac.aspx` | Buôn Kuốp source URL |
| `BUONKUOP_PROXY` | *unset* | One or more preferred proxies for Buôn Kuốp (comma- or newline-separated; supports `http://`, `https://`, `socks5://`, `socks5h://`, `socks4://`, `socks4a://`) |
| `BUONKUOP_PROXY_FILE` | `app/buonkuop-proxies-backup.json,app/buonkuop-proxies.json` | One or more fallback proxy list files (JSON or plain text, comma- or newline-separated). Set to `off`, `none`, `false`, `0`, or an empty string to disable |
| `BUONKUOP_PROXY_AUTO_REFRESH` | `true` | Automatically fetch additional Vietnam proxies online (ProxyScrape / GeoNode) only when all static proxies in the file fail |
| `VGTB_CONFIG` | `api` | Read VGTB directly. Set an empty string to disable scheduled VGTB collection or supply the path to a JSON file |
| `VGTB_USERNAME` / `VGTB_PASSWORD` | *unset* | Fallback credentials when the data API requires authentication (HTTP 401) |
| `VGTB_TOKEN` | *unset* | Optional bearer token sent with the first request and subsequent requests |
| `VRAIN_PROVINCE_FILTER` | *unset* | Comma-separated province names for Vrain, e.g. `Đắk Lắk,Đắk Nông` |
| `QUANTRAC_DATA` | `./data` | Directory for `quantrac.db`, `excel/` and `exports/` |
| `QUANTRAC_SCHEDULER` | `true` | Set to `false` to disable scheduled jobs and collection at startup |
| `QUANTRAC_COLLECT_ON_START` | `if-empty` | Choose `if-empty` (empty DB, or retry any missing/failed source after restart), `true` (always) or `false` (never) |
| `QUANTRAC_COLLECT_CRON` | `5 * * * *` | Collection schedule in Vietnam time (`Asia/Ho_Chi_Minh`) |
| `QUANTRAC_DAILY_EXPORT` | `true` | Automatically export the previous day's readings to `data/excel/` |
| `QUANTRAC_EXPORT_CRON` | `15 0 * * *` | Daily Excel export schedule (`00:15` Vietnam time) |
| `QUANTRAC_RETENTION_DAYS` | `0` | Days to retain readings. Set `0` to keep them indefinitely |

### 3. Run Node.js locally

*Buôn Kuốp proxy note:* When deployed outside Vietnam (such as BotKeep Cloud), `buonkuop.vn:2016` may block overseas IPs. The repository bundles [app/buonkuop-proxies-backup.json](app/buonkuop-proxies-backup.json) and [app/buonkuop-proxies.json](app/buonkuop-proxies.json) for automatic Vietnam proxy failover whenever direct access fails (shared by both Node.js and Python). If all proxies in the file fail and `BUONKUOP_PROXY_AUTO_REFRESH=true`, the collector fetches additional Vietnam proxies online from ProxyScrape / GeoNode as a last-resort fallback. Free proxies rotate and expire over time; for stable operation, replace that file or set `BUONKUOP_PROXY` to your own Vietnam proxy. Set `BUONKUOP_PROXY_FILE=off` to disable the fallback proxy file. Credentials in proxy URLs are masked in logs and errors and are never saved to SQLite.

Skip the `git clone` line if you already have the repository at `~/quantrac`.

```bash
git clone https://github.com/mrthienthuy1068-ux/quantrac.git ~/quantrac
cd ~/quantrac
npm install
npm start
```

Open the [dashboard](http://127.0.0.1:8088/). You can also run collection and export commands manually from the project directory.

```bash
npm run collect
node node/collect.js --source vrain --prune
npm run export:daily
node node/export-daily.js 2026-12-06
```

---

## Dashboard and email alerts

The app tracks Vrain, Buôn Kuốp and Vu Gia – Thu Bồn independently. It reports a failed collection when a connection fails, an API returns an error or a live source returns no valid readings. Zero values and unchanged measurements are valid.

- **Dashboard** alerts show the source name and time in Vietnam on a red banner. Click **Xem nhật ký** (view log) to see failures for that source. The alert stays visible during retries. After a successful run, the banner disappears and an open dashboard briefly shows a green recovery message.
- **Email** works even when the browser is closed. For each source, the app sends one message when an outage starts and one when collection recovers. If delivery fails, collection continues for the other sources. The next run retries any notification that still applies. Keep the SQLite database on persistent storage to avoid duplicate notifications after a redeployment.

The default collection schedule checks the sources at five minutes past each hour. **Tự cập nhật** (auto-refresh) reloads the visible dashboard every 60 seconds. **Làm mới** (refresh) only reads saved results. Automatic alerts depend on the app and its collection schedule running.

### Set up Gmail on BotKeep

1. Sign in to the sending Gmail account, enable **2-Step Verification** and open [Google App Passwords](https://myaccount.google.com/apppasswords). Create an app password for `QuanTrac`. Copy the 16 characters without spaces and keep the password private.
2. On [BotKeep](https://botkeep.cloud/app), open **quantrac → GitHub**, update from `main` and run `npm install` to install the email dependency.
3. In **Environment**, add the variables below. Replace the example addresses with your own and save the app password as a **Secret**. You can use the same Gmail account to send and receive alerts.

   | Variable | Example value |
   | --- | --- |
   | `QUANTRAC_SMTP_HOST` | `smtp.gmail.com` |
   | `QUANTRAC_SMTP_PORT` | `465` |
   | `QUANTRAC_SMTP_USER` | `sender@example.com` |
   | `QUANTRAC_SMTP_PASSWORD` | App password from step 1 |
   | `QUANTRAC_ALERT_TO` | `recipient@example.com` |

4. Click **Save**, then **Restart**. If you have a terminal in the app environment, run `npm run alert:test` once. Look for **[Quan trắc] Thư thử** in your inbox and spam folder. This command sends a test email without contacting data sources or recording a failure.

The host needs outbound access to your SMTP server. Port `465` uses TLS from the start of the connection. Use port `587` if your provider supports STARTTLS. Set `QUANTRAC_ALERT_FROM` if your authorized sender address differs from the SMTP username. Unset `QUANTRAC_ALERT_TO` to disable email. Dashboard alerts remain active.

With **Python and systemd**, add these variables to `~/quantrac/web.env` (permissions `0600`), one `NAME=value` per line. The collection service reads the file on its next run. To send a test email, run `.venv/bin/python -m app.alerts --test` in a shell with those variables loaded.

## VGTB API

By default, both Python and Node.js query the Vu Gia – Thu Bồn (VGTB) API directly for hydrological stations, hydropower reservoirs and irrigation reservoirs. Leave credentials unset while the API permits public reads. After a run, open **Nhật ký thu thập** (collection log), select **Nguồn → Vu Gia – Thu Bồn** (source) and check the **Kết quả** (result) column.

If the VGTB website or sign-in service fails, the app can still retrieve data that the API serves without authentication. The website and API share a domain. If the domain or data API goes down, the app logs the failure and retries on schedule. You can still browse and export readings saved in SQLite.

To collect immediately, run `.venv/bin/python -m app.collect --source vgtb` or `npm run collect -- --source vgtb`. The paths below are relative to `https://vgtb.thientaivietnam.com/api/v1/`. See the [VGTB API specification](https://vgtb.thientaivietnam.com/openapi.json).

| Data | GET path | Response |
| --- | --- | --- |
| KTTV station catalog | `kttv/stations?limit=500&offset=0` | The collector reads all pages and uses `station_id` to store the name, province, river and flood thresholds for each station, including stations with no readings |
| Hydrological stations (KTTV) | `kttv/matrix?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD&frequency=1h` | One row per station with hourly water levels in metres, station code, river, province and three flood warning thresholds. Times use Vietnam time |
| Hydropower reservoirs | `reservoirs` and `reservoirs/observations/matrix` | Reservoir catalog, latest observation time, water level, storage volume, inflow and discharge by outlet |
| Irrigation reservoirs | `irrigation-reservoirs` and `irrigation-reservoirs/observations/matrix` | Reservoir catalog, district, water level, storage volume, percentage of design capacity, inflow and outflow |
| Daily readings for one reservoir | `reservoirs/{id}/observations?date=YYYY-MM-DD` or `irrigation-reservoirs/{id}/observations?date=YYYY-MM-DD` | Use the reservoir `id` from the catalog. The response contains an `items` array |

The app fetches the current day's KTTV matrix and the latest readings for each reservoir. For a reservoir with readings today, it also requests today's history on the first collection or after a gap of more than an hour. Older readings retain their original timestamps. Missing values remain missing. The app excludes 12-hour forecasts, starred KTTV cells and future timestamps.

In **Bộ lọc dữ liệu** (filters), click **Mực nước KTTV · Vu Gia – Thu Bồn** to open the station list and water level table. This keeps the selected dates and resets the other filters. Use **Tìm trong danh mục** (search the catalog) to find stations by name, code, river or province, with or without Vietnamese accents. For example, `cam le` finds Cẩm Lệ (71521), `71529` finds Nông Sơn and `da nang` finds stations in Đà Nẵng. Click a station name to view its chart for the selected period.

The catalog shows the latest stored water level with its original timestamp. The table below keeps station names visible even if there are no readings in the selected period. The KTTV time series and Excel export use only observations from the matrix. If the catalog is temporarily unavailable, the app uses station names from the matrix and retains previously saved stations.

To include reservoirs, select **Tất cả** (all categories) and **Nguồn → Vu Gia – Thu Bồn** (source), clear the metric filter if needed and click **Áp dụng** (apply). Open **Danh mục trạm và hồ Vu Gia – Thu Bồn** (station and reservoir catalog) to filter by area and check the published water level thresholds.

### Authentication and file imports

Set variables in the app's **Environment** on BotKeep or in `~/quantrac/web.env` with systemd.

- In the default `VGTB_CONFIG=api` mode, if an unauthenticated request returns HTTP 401 and both `VGTB_USERNAME` and `VGTB_PASSWORD` are available, the app signs in once and retries that request. It reuses the access token for the rest of the run.
- If you set `VGTB_TOKEN`, the app sends it from the first request. A rejected token or an HTTP 403 response ends the VGTB run and records an error in the log.
- For offline imports, set `VGTB_CONFIG` to the path of a `vgtb-api-v1` JSON snapshot or a mapping that uses the `file` field. The collector only needs read access to the input files.
- Set `VGTB_CONFIG` to an empty string to disable scheduled VGTB collection.

This example maps an operator-provided JSON file. Adapt the field names and the path to the records to match your file.

```json
{
  "kttv": {
    "file": "tram.json",
    "records": "data.stations",
    "fields": {"id": "ma", "name": "ten", "time": "thoi_diem_do", "city": "tinh"},
    "metrics": {"water_level_m": "muc_nuoc_met", "discharge_m3s": "luu_luong_m3_giay"}
  }
}
```

- Each key (`kttv`, `reservoir`, `irrigation`) defines a category. The app resolves `file` relative to the configuration file. To read an API, replace `file` with `url` and supply the official HTTPS address. The app sends `VGTB_TOKEN` to the VGTB host. For any other host, enable `"bearer": true` only if the token was issued for that host.
- `records` is the path to the array of readings. Omit it if the JSON root is already an array. Each record needs an ID, a name, a timestamp and at least one mapped measurement field. The `city` field is optional. The app identifies stations by category and ID, so stations with the same name or IDs reused across categories keep separate time series.
- Use ISO timestamps such as `2026-12-07T01:15:10Z` or `2026-12-07 08:15:10`. The app interprets timestamps without a time zone as Vietnam time and stores times to the second. Match the units in the [metric catalog](app/monitoring.json). A `null` value represents a missing reading. Zero is a valid measurement.
- Reimport a file to apply corrected readings. The app saves data only after it has read every configured category successfully.

## Using the dashboard

The dashboard uses Vietnamese labels. The labels below match the controls on screen.

- In **Dữ liệu quan trắc** (monitoring data), choose **Thủy văn (KTTV)** (hydrology), **Hồ chứa** (reservoirs), **Hồ thủy lợi** (irrigation reservoirs) or **Tất cả** (all). Filter by source, province or city, station or reservoir name, metric and date in Vietnam time.
- **Mới nhất trong kỳ** (latest in range) shows the latest time and value for each station and metric, plus the change from the preceding reading in the selected period. A dash indicates that one or both values are missing. **Theo thời gian** (time series) shows measurements by timestamp.
- Click **Áp dụng** (apply) after changing filters. The table, charts and **Tải Excel** (download Excel) use the same applied filters. **Trạm / hồ** (station or reservoir) matches parts of names and treats `%` and `_` as literal characters. For VGTB hydrological stations you can also enter an unaccented name, station code or province.
- Each page lists 25 station and metric pairs. The time series table shows 24 timestamps at a time. Use **Khoảng trước** (previous) and **Khoảng tiếp** (next) to move through them. The API limits each web query or download to 31 days.
- In **Bảng số liệu** (data table), click a row's **Biểu đồ** (chart) icon to display its metric below the table. Choose another row's icon to switch charts. Click the same icon or **×** to close. Clicking the station name still opens the detail dialog.
- In **Nhật ký thu thập** (collection log), filter by source and result to see start and end times, changed row counts and messages. **Làm mới** (refresh) reloads saved data only.
- **Tự cập nhật** (auto-refresh) updates the current view and source status every 60 seconds. You can turn it off. Automatic requests pause while the tab is hidden.

The dashboard shows a status for each source. VGTB displays **Chưa cấu hình** (unconfigured) when `VGTB_CONFIG` is empty and there are no stored readings or previous runs. A source is marked stale if its latest reading is over 120 minutes old or a run has been in progress for at least 15 minutes. Row and station counts cover the entire database. The same summary is available at `/api/summary`.

### Reading a chart

- **Cả kỳ** (full range) shows the entire applied date range, even in **Mới nhất trong kỳ** mode. The **6 giờ**, **12 giờ** and **24 giờ** buttons show the last 6, 12 or 24 hours ending at the latest numeric reading in that range. They update only the chart, its statistics and its detail table. The Excel date range stays the same.
- Hover, tap or use the arrow keys on the chart to inspect a timestamp and value. Click **Phóng to biểu đồ** to enlarge the chart. Press `Esc` to shrink it, then again to close it. Open **Xem số liệu dạng bảng** for individual readings and notes.
- Rainfall appears as bars. **Tổng lượng mưa** (total rainfall) sums the available hourly rainfall measurements. Missing hours can make the total lower than actual rainfall. The cumulative rain counter appears separately.
- Other metrics use line charts with gaps at missing values. Statistics include zero readings. For VGTB hydrological gauges, click **Báo động 1** (alert level 1) to toggle the reference line when the station publishes that threshold.

## Data and Excel exports

For Vrain, the app stores the source counter and calculates hourly rainfall from the difference between readings. The first sample, a missed hour or a counter reset leaves that interval's rainfall unknown. Repeated runs within an hour retain the same baseline. The next hour starts from the most recent counter in the previous hour. The hour label identifies the sampling interval.

For Buôn Kuốp TTV gauges, the web table shows only readings taken exactly on the hour (`:00`). Excel retains all original readings, including 15-minute samples. An export can therefore contain more measurements than the web table shows.

Each source has a worksheet with one row per station and metric pair and one column per timestamp. The `ThongTin` sheet explains the filters, units and layout. When a sheet reaches Excel's 16,384-column limit, the app continues on sheets with suffixes such as `_2` and `_3`. It deletes temporary downloads after sending them to the browser and keeps daily exports in `data/excel/`.

Upgrades add tables and indexes while preserving existing data. For very old databases without `station_id`, the app stops and requests a migration. During a mid-hour upgrade, the app restores the rainfall baseline from the previous hour's raw counter when enough information is available. Otherwise the interval remains unknown. Upgrading does not correct historical measurement errors automatically.

## Running the tests

Run these commands from the project directory. Tests use temporary databases and sample data. Both browser checks require `uv` and Chromium. Set `CHROMIUM_PATH` to the browser executable if it is outside the default search path.

### Python tests

```bash
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q -p no:cacheprovider
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/browser_smoke.py
```

### Node.js tests

```bash
npm test
for f in index.js node/*.js node/collectors/*.js app/static/*.js tests/node/*.js; do node --check "$f" || exit 1; done
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/node/browser_smoke.py
```

The dashboard serves its fonts and other assets locally from [`app/static/`](app/static/) and works without a CDN.
