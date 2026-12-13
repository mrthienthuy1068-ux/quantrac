import io
import json
from functools import partial
from pathlib import Path
from runpy import run_path
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi.testclient import TestClient
from openpyxl import load_workbook

from app import config
from app.collectors import vgtb
from app.web import app

FIXTURES = Path(__file__).parent / "fixtures" / "vgtb"
DAY = {"from": "2026-12-07", "to": "2026-12-07"}


@pytest.fixture
def native_api(monkeypatch):
    for key in ("VGTB_CONFIG", "VGTB_TOKEN", "VGTB_USERNAME", "VGTB_PASSWORD"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(config, "VGTB_CONFIG", run_path(config.__file__)["VGTB_CONFIG"])


def test_vgtb_enabled_by_default_and_explicitly_disabled_by_empty_setting(native_api, monkeypatch):
    assert config.VGTB_CONFIG == "api"
    monkeypatch.setenv("VGTB_CONFIG", "")
    assert run_path(config.__file__)["VGTB_CONFIG"] == ""


def set_credentials(monkeypatch, account, token):
    if account:
        monkeypatch.setenv("VGTB_USERNAME", "test-account")
        monkeypatch.setenv("VGTB_PASSWORD", "unused-password")
    if token:
        monkeypatch.setenv("VGTB_TOKEN", token)


@pytest.mark.parametrize(("account", "token"), [(False, None), (True, None), (True, "test-token")])
def test_native_api_reads_all_three_groups_without_sign_in(db_conn, native_api, monkeypatch, account, token):
    set_credentials(monkeypatch, account, token)
    catalog = {"items": [], "total": 0}
    routes = {
        "/api/v1/kttv/matrix": {"time_headers": ["00:00"], "rows": [
            {"station_id": "A", "name": "Gauge A", "values": {"00:00": 0}}]},
        "/api/v1/reservoirs": catalog,
        "/api/v1/reservoirs/observations/matrix": [],
        "/api/v1/irrigation-reservoirs": catalog,
        "/api/v1/irrigation-reservoirs/observations/matrix": [],
    }

    def respond(request):
        assert request.method == "GET"
        assert request.url.host == "vgtb.thientaivietnam.com"
        assert request.headers.get("Authorization") == ("Bearer " + token if token else None)
        return httpx.Response(200, json=routes.pop(request.url.path))

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    assert vgtb.collect(db_conn) == 1
    assert not routes


def test_native_api_rejects_missing_measurements_but_allows_offline_catalog(db_conn, native_api, monkeypatch, tmp_path):
    snapshot = json.loads((FIXTURES / "native-api.json").read_text())
    for category in ("reservoir", "irrigation"):
        snapshot[category]["matrix"] = []
        snapshot[category]["history"] = []
    snapshot["kttv"]["rows"][0]["values"]["08:00"] = None
    monkeypatch.setattr(vgtb.vgtb_api, "download", lambda *_: snapshot)
    with pytest.raises(ValueError, match="VGTB không trả về số đo hợp lệ"):
        vgtb.collect(db_conn)
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 0

    snapshot["kttv"]["rows"] = []
    file = tmp_path / "catalog.json"
    file.write_text(json.dumps(snapshot))
    monkeypatch.setattr(config, "VGTB_CONFIG", str(file))
    assert vgtb.collect(db_conn) == 0
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 3


@pytest.mark.parametrize(("status", "account", "token"), [
    (401, False, None), (401, True, "expired-test-token"),
    (403, True, None), (503, True, None), (307, True, None),
])
def test_read_errors_do_not_trigger_sign_in(db_conn, native_api, monkeypatch, status, account, token):
    set_credentials(monkeypatch, account, token)
    calls = []

    def respond(request):
        calls.append(request.method)
        return httpx.Response(status, headers={"location": "https://example.invalid/"})

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    with pytest.raises(ValueError, match=f"HTTP {status}"):
        vgtb.collect(db_conn)
    assert calls == ["GET"]


def test_native_api_retries_the_challenged_get_and_reuses_the_token(db_conn, native_api, monkeypatch):
    monkeypatch.setenv("VGTB_USERNAME", "test+viewer")
    monkeypatch.setenv("VGTB_PASSWORD", " demo&pass=+ ")
    calls = []

    def respond(request):
        route = request.url.path
        calls.append((request.method, request.url))
        assert request.url.host == "vgtb.thientaivietnam.com"
        if request.method == "POST":
            assert route == "/api/v1/login/access-token"
            assert "Authorization" not in request.headers and not request.url.query
            assert request.headers["content-type"] == "application/x-www-form-urlencoded"
            assert parse_qs(request.content.decode()) == {
                "username": ["test+viewer"], "password": [" demo&pass=+ "], "grant_type": ["password"],
            }
            return httpx.Response(200, json={"access_token": "session-test-token"})
        assert request.method == "GET" and not request.content
        if len(calls) == 1:
            assert "Authorization" not in request.headers
            return httpx.Response(401)
        assert request.headers["Authorization"] == "Bearer session-test-token"
        if route.endswith("/kttv/matrix"):
            return httpx.Response(200, json={"time_headers": ["00:00"], "rows": [
                {"station_id": "A", "name": "Gauge A", "values": {"00:00": 1.5}}]})
        payload = [] if route.endswith("/observations/matrix") else {"total": 0, "items": []}
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    assert vgtb.collect(db_conn) == 1
    assert [method for method, _ in calls] == ["GET", "POST"] + ["GET"] * 5
    assert calls[0] == calls[2]
    assert db_conn.execute("SELECT value FROM readings").fetchone()[0] == 1.5


@pytest.mark.parametrize(("status", "body", "message", "methods"), [
    (403, {"detail": "private response"}, "HTTP 403", ["GET", "POST"]),
    (307, {}, "HTTP 307", ["GET", "POST"]),
    (200, {"access_token": "invalid\ntoken"}, "token hợp lệ", ["GET", "POST"]),
    (200, {"access_token": "rejected-token"}, "HTTP 401", ["GET", "POST", "GET"]),
])
def test_failed_authentication_stops_collection(db_conn, native_api, monkeypatch, status, body, message, methods):
    monkeypatch.setenv("VGTB_USERNAME", "test-account")
    monkeypatch.setenv("VGTB_PASSWORD", "private test password")
    requests = []

    def respond(request):
        requests.append(request.method)
        assert len(requests) <= len(methods)
        if request.method == "GET":
            return httpx.Response(401)
        assert str(request.url) == "https://vgtb.thientaivietnam.com/api/v1/login/access-token"
        return httpx.Response(status, json=body, headers={"location": "https://example.invalid/"})

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    with pytest.raises(ValueError, match=message) as error:
        vgtb.collect(db_conn)
    assert requests == methods
    assert "private" not in str(error.value)
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 0


def test_three_groups_through_the_web_and_excel(db_conn, monkeypatch):
    monkeypatch.setattr(config, "VGTB_CONFIG", str(FIXTURES / "feeds.json"))
    assert vgtb.collect(db_conn) == 6
    assert vgtb.collect(db_conn) == 0
    with TestClient(app) as client:
        for category, expected in [("kttv", 4), ("reservoir", 1), ("irrigation", 1)]:
            rows = client.get("/api/rows", params={**DAY, "category": category}).json()
            assert rows["total"] == rows["raw_total"] == expected
            assert all(r["category"] == category for r in rows["rows"])
        gauges = client.get("/api/stations", params={"source": "vgtb", "category": "kttv"}).json()
        assert len({g["id"] for g in gauges}) == 2
        sid = next(g["id"] for g in gauges if g["uuid"] == "01")
        points = client.get("/api/series", params={**DAY, "station_id": sid, "metric": "water_level_m"}).json()["points"]
        assert [(p["ts"], p["value"]) for p in points] == [
            ("2026-12-07 07:45", 1.5), ("2026-12-07 08:15:10", 0), ("2026-12-07 08:15:20", None)]
        latest = client.get("/api/matrix", params={**DAY, "source": "vgtb", "category": "kttv", "mode": "latest"}).json()
        values = next(group["values"] for group in latest["groups"] if group["station_id"] == sid)
        assert sorted(values) == ["2026-12-07 08:15:10", "2026-12-07 08:15:20"]
        fields = client.get("/api/filters?category=irrigation").json()
        assert fields["sources"] == ["vgtb"]
        assert [m["id"] for m in fields["metrics"]] == ["storage_million_m3"]
        assert client.get("/api/filters?category=unknown").status_code == 400
        filtered = {**DAY, "category": "irrigation", "station": "Hồ kiểm thử"}
        matrix = client.get("/api/matrix", params=filtered).json()
        assert matrix["groups"][0]["values"]["2026-12-07 08:15"]["value"] == 0
        export = client.get("/export.xlsx", params=filtered)
        assert export.headers["X-Rows"] == "1"
        wb = load_workbook(io.BytesIO(export.content), read_only=True)
        try:
            assert list(wb["VGTB"].values)[1] == ("Hồ kiểm thử", "Dung tích hồ", "triệu m³", 0, "01", "Hồ thủy lợi")
        finally:
            wb.close()


def test_denied_read_does_not_import_earlier_group_or_expose_token(db_conn, monkeypatch, tmp_path):
    feeds = json.loads((FIXTURES / "feeds.json").read_text())
    feeds["kttv"]["file"] = str(FIXTURES / "observations.json")
    del feeds["reservoir"]["file"]
    feeds["reservoir"].update(url="https://example.invalid/read", bearer=True)
    path = tmp_path / "feeds.json"
    path.write_text(json.dumps(feeds))
    monkeypatch.setattr(config, "VGTB_CONFIG", str(path))
    monkeypatch.setenv("VGTB_TOKEN", "test-token")

    def denied(url, *, headers, timeout, follow_redirects):
        assert headers["Authorization"] == "Bearer test-token"
        assert not follow_redirects
        return httpx.Response(403)

    monkeypatch.setattr(httpx, "get", denied)
    with pytest.raises(ValueError, match="HTTP 403") as error:
        vgtb.collect(db_conn)
    assert "test-token" not in str(error.value)
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 0


def test_https_feed_correction_updates_the_same_reading(db_conn, monkeypatch, tmp_path):
    spec = json.loads((FIXTURES / "feeds.json").read_text())["irrigation"]
    del spec["file"]
    spec["url"] = "https://example.invalid/authorized-feed"
    path = tmp_path / "feeds.json"
    path.write_text(json.dumps({"irrigation": spec}))
    monkeypatch.setattr(config, "VGTB_CONFIG", str(path))
    payload = json.loads((FIXTURES / "observations.json").read_text())
    monkeypatch.setattr(httpx, "get", lambda *args, **kwargs: httpx.Response(200, json=payload))
    assert vgtb.collect(db_conn) == 1
    payload["samples"]["irrigation"][0]["volume"] = 2.25
    assert vgtb.collect(db_conn) == 1
    assert vgtb.collect(db_conn) == 0
    payload["samples"]["irrigation"][0]["volume"] = None
    with pytest.raises(ValueError, match="VGTB không trả về số đo hợp lệ"):
        vgtb.collect(db_conn)
    payload["samples"]["irrigation"] = []
    with pytest.raises(ValueError, match="VGTB không trả về số đo hợp lệ"):
        vgtb.collect(db_conn)
    assert [r["value"] for r in db_conn.execute("SELECT value FROM readings")] == [2.25]


def test_native_matrix_catalog_history_and_forecast_boundary(db_conn, monkeypatch):
    monkeypatch.setattr(config, "VGTB_CONFIG", str(FIXTURES / "native-api.json"))
    assert vgtb.collect(db_conn) == 7
    assert vgtb.collect(db_conn) == 0
    assert db_conn.execute("SELECT value_text FROM readings WHERE value=10").fetchone()[0] == "Xu thế: Lên"
    with TestClient(app) as client:
        sites = client.get("/api/stations?source=vgtb&category=irrigation").json()
        assert {s["uuid"]: s["last_ts"] for s in sites} == {"I2": "2026-12-06 07:00", "I3": None}
        assert next(s for s in sites if s["uuid"] == "I2")["district"] == "District"
        rows = client.get("/api/rows", params={**DAY, "source": "vgtb"}).json()["rows"]
        assert {(r["ts"], r["value"]) for r in rows if r["category"] == "kttv"} == {("2026-12-07 08:00", -0.25)}
        metrics = {(r["ts"], r["metric_code"]): r["value"] for r in rows if r["category"] == "reservoir"}
        assert metrics[("2026-12-07 08:00", "water_level_m")] == 98
        assert metrics[("2026-12-07 08:00", "turbine_flow_m3s")] == 0
        assert metrics[("2026-12-07 08:00", "downstream_flow_m3s")] is None
