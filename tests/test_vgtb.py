import io
import json
from functools import partial
from pathlib import Path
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


def test_native_api_authentication_for_all_three_groups(db_conn, monkeypatch):
    monkeypatch.setattr(config, "VGTB_CONFIG", "api")
    monkeypatch.delenv("VGTB_TOKEN", raising=False)
    monkeypatch.delenv("VGTB_USERNAME", raising=False)
    monkeypatch.delenv("VGTB_PASSWORD", raising=False)
    catalog = {"items": [], "total": 0}
    routes = {
        "/api/v1/kttv/matrix": {"time_headers": [], "rows": []},
        "/api/v1/reservoirs": catalog,
        "/api/v1/reservoirs/observations/matrix": [],
        "/api/v1/irrigation-reservoirs": catalog,
        "/api/v1/irrigation-reservoirs/observations/matrix": [],
    }
    requests = []

    def respond(request):
        requests.append(request.url.path)
        assert request.url.host == "vgtb.thientaivietnam.com"
        if request.headers.get("Authorization") == "Bearer expired-test-token":
            return httpx.Response(401)
        assert request.headers.get("Authorization") == "Bearer test-token"
        return httpx.Response(200, json=routes.pop(request.url.path))

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    with pytest.raises(ValueError, match="VGTB_TOKEN"):
        vgtb.collect(db_conn)
    assert requests == []
    monkeypatch.setenv("VGTB_USERNAME", "test-account")
    monkeypatch.setenv("VGTB_PASSWORD", "unused-password")
    monkeypatch.setenv("VGTB_TOKEN", "expired-test-token")
    with pytest.raises(ValueError, match="HTTP 401"):
        vgtb.collect(db_conn)
    assert requests == ["/api/v1/kttv/matrix"]
    monkeypatch.setenv("VGTB_TOKEN", "test-token")
    assert vgtb.collect(db_conn) == 0
    assert not routes


def test_native_api_logs_in_once_per_collection(db_conn, monkeypatch):
    monkeypatch.setattr(config, "VGTB_CONFIG", "api")
    monkeypatch.delenv("VGTB_TOKEN", raising=False)
    monkeypatch.setenv("VGTB_USERNAME", "test+viewer")
    monkeypatch.setenv("VGTB_PASSWORD", " demo&pass=+ ")
    calls = []

    def respond(request):
        route = request.url.path
        calls.append((request.method, route))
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
        assert request.headers["Authorization"] == "Bearer session-test-token"
        if route.endswith("/kttv/matrix"):
            return httpx.Response(200, json={"time_headers": ["00:00"], "rows": [
                {"station_id": "A", "name": "Gauge A", "values": {"00:00": 1.5}}]})
        payload = [] if route.endswith("/observations/matrix") else {"total": 0, "items": []}
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    assert vgtb.collect(db_conn) == 1
    assert [method for method, _ in calls] == ["POST"] + ["GET"] * 5
    assert db_conn.execute("SELECT value FROM readings").fetchone()[0] == 1.5


@pytest.mark.parametrize(("status", "body", "message"), [
    (403, {"detail": "private response"}, "HTTP 403"),
    (307, {}, "HTTP 307"),
    (200, {"access_token": "invalid\ntoken"}, "token hợp lệ"),
])
def test_failed_login_stops_before_reading_data(db_conn, monkeypatch, status, body, message):
    monkeypatch.setattr(config, "VGTB_CONFIG", "api")
    monkeypatch.delenv("VGTB_TOKEN", raising=False)
    monkeypatch.setenv("VGTB_USERNAME", "test-account")
    monkeypatch.setenv("VGTB_PASSWORD", "private test password")
    requests = []

    def respond(request):
        requests.append((request.method, str(request.url)))
        return httpx.Response(status, json=body, headers={"location": "https://example.invalid/"})

    monkeypatch.setattr(httpx, "Client", partial(httpx.Client, transport=httpx.MockTransport(respond)))
    with pytest.raises(ValueError, match=message) as error:
        vgtb.collect(db_conn)
    assert requests == [("POST", "https://vgtb.thientaivietnam.com/api/v1/login/access-token")]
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
