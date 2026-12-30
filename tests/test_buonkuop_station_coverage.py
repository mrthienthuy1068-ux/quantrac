import base64
import json
import socket
import socketserver
import threading
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

import httpx
import pytest

from app import config
from app.collectors import buonkuop, buonkuop_proxy
from app.collectors.buonkuop import _parse_ts

TZ = ZoneInfo("Asia/Ho_Chi_Minh")


def test_parse_webforms_timestamp_with_spaces_around_colon():
    now = datetime(2026, 11, 16, 20, 40, tzinfo=TZ)
    ts = _parse_ts("16 / 11 20 : 30", now)
    assert ts == datetime(2026, 11, 16, 20, 30, tzinfo=TZ)


def test_parse_webforms_timestamp_for_station_rows():
    now = datetime(2026, 11, 16, 20, 40, tzinfo=TZ)
    ts = _parse_ts("16 / 11 19 : 45", now)
    assert ts == datetime(2026, 11, 16, 19, 45, tzinfo=TZ)


def test_ktvv_station_tables_are_identified_as_observation_gauges():
    from app.collectors.buonkuop import COLUMNS
    assert COLUMNS["Mực nước (m)"][0] == "water_level_m"


def test_pump_data_rejects_missing_levels_and_accepts_repeated_zero(db_conn, monkeypatch):
    now = datetime(2026, 12, 7, 8, 15, tzinfo=TZ)

    def collect_level(level):
        html = f"""
        <h5 class="card-title">Trạm bơm</h5>
        <table><tr><th>Ký hiệu</th><th>Tên trạm</th><th>Mực nước</th><th>Sân/đường</th></tr>
        <tr><td>TB1</td><td>Bơm Krông Ana</td><td>{level}</td><td>421,0</td></tr></table>"""
        monkeypatch.setattr(buonkuop, "_get", lambda _: httpx.Response(200, text=html))
        return buonkuop.collect(db_conn, now)

    for invalid in ("-", "NaN"):
        with pytest.raises(RuntimeError, match="Buôn Kuốp không trả về số đo hợp lệ"):
            collect_level(invalid)
    assert db_conn.execute("SELECT COUNT(*) FROM stations").fetchone()[0] == 0
    assert collect_level("0") == 1
    assert collect_level("0") == 0


def _unused_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_server(server):
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    return server.server_address[1]


def _stop_server(server):
    server.shutdown()
    server.server_close()


def _recv_exact(sock, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise EOFError("unexpected eof")
        buf.extend(chunk)
    return bytes(buf)


def _pipe_sockets(a, b):
    def copy(src, dst):
        try:
            while True:
                data = src.recv(4096)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    t1 = threading.Thread(target=copy, args=(a, b), daemon=True)
    t2 = threading.Thread(target=copy, args=(b, a), daemon=True)
    t1.start()
    t2.start()
    t1.join(timeout=5)
    t2.join(timeout=5)


def test_parse_proxy_list_text_filters_ranks_and_deduplicates():
    raw_json = json.dumps([
        {"ip_address": "1.1.1.1", "port": 1080, "protocols": ["SOCKS4"], "country_code": "VN", "uptime": 100, "latency": 10, "is_working": True},
        {"ip_address": "2.2.2.2", "port": 1080, "protocols": ["SOCKS5"], "country_code": "VN", "uptime": 99, "latency": 50, "is_working": True},
        {"ip_address": "3.3.3.3", "port": 8080, "protocols": ["HTTP"], "country_code": "VN", "uptime": 90, "latency": 100, "is_working": True},
        {"ip_address": "4.4.4.4", "port": 8080, "protocols": ["HTTP", "HTTPS"], "country_code": "VN", "uptime": 95, "latency": 200, "is_working": True},
        {"ip_address": "5.5.5.5", "port": 8080, "protocols": ["HTTPS"], "country_code": "VN", "uptime": 95, "latency": 120, "is_working": True},
        {"ip_address": "6.6.6.6", "port": 8080, "protocols": ["HTTPS"], "country_code": "US", "uptime": 100, "latency": 10, "is_working": True},
        {"ip_address": "7.7.7.7", "port": 8080, "protocols": ["HTTPS"], "country_code": "VN", "uptime": 100, "latency": 1, "is_working": False},
        {"ip_address": "5.5.5.5", "port": 8080, "protocols": ["HTTP"], "country_code": "VN", "uptime": 50, "latency": 900, "is_working": True},
    ])
    assert buonkuop_proxy.parse_proxy_list_text(raw_json) == [
        "http://5.5.5.5:8080",
        "http://4.4.4.4:8080",
        "socks5h://2.2.2.2:1080",
        "http://3.3.3.3:8080",
        "socks4a://1.1.1.1:1080",
        "http://6.6.6.6:8080",
    ]

    plain = "# comment\n\nhttp://10.0.0.1:8080\n10.0.0.2:3128\nhttp://10.0.0.1:8080\nsocks5://10.0.0.3:1080\n"
    assert buonkuop_proxy.parse_proxy_list_text(plain) == [
        "http://10.0.0.1:8080",
        "http://10.0.0.2:3128",
        "socks5://10.0.0.3:1080",
    ]


def test_fetch_via_proxy_http_connect_socks5_and_socks4a():
    class TargetHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = f'<h5 class="card-title">BUÔN KUỐP</h5> host={self.headers.get("Host")}'.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    target = HTTPServer(("127.0.0.1", 0), TargetHandler)
    target_port = _start_server(target)

    seen = {}

    class HttpProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            seen["http_auth"] = self.headers.get("Proxy-Authorization")
            parsed = urlsplit(self.path)
            path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
            resp = httpx.get(f"http://127.0.0.1:{target_port}{path}", headers={"Host": self.headers.get("Host")})
            self.send_response(resp.status_code)
            self.send_header("Content-Type", resp.headers.get("Content-Type", "text/html"))
            self.send_header("Content-Length", str(len(resp.content)))
            self.end_headers()
            self.wfile.write(resp.content)

        def do_CONNECT(self):  # noqa: N802
            seen["connect_path"] = self.path
            seen["connect_auth"] = self.headers.get("Proxy-Authorization")
            self.send_response(407, "Proxy Authentication Required")
            self.end_headers()

        def log_message(self, *args):
            pass

    http_proxy = HTTPServer(("127.0.0.1", 0), HttpProxyHandler)
    http_proxy_port = _start_server(http_proxy)

    class ThreadedTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        daemon_threads = True

    class Socks5Handler(socketserver.BaseRequestHandler):
        def handle(self):
            sock = self.request
            try:
                head = _recv_exact(sock, 2)
                methods = _recv_exact(sock, head[1])
                if 2 in methods:
                    sock.sendall(b"\x05\x02")
                    ver_ulen = _recv_exact(sock, 2)
                    user = _recv_exact(sock, ver_ulen[1]).decode("utf-8")
                    plen = _recv_exact(sock, 1)[0]
                    pwd = _recv_exact(sock, plen).decode("utf-8")
                    seen["socks5_auth"] = f"{user}:{pwd}"
                    sock.sendall(b"\x01\x00")
                else:
                    sock.sendall(b"\x05\x00")
                req_head = _recv_exact(sock, 4)
                atyp = req_head[3]
                if atyp == 1:
                    dest_host = socket.inet_ntoa(_recv_exact(sock, 4))
                elif atyp == 3:
                    dlen = _recv_exact(sock, 1)[0]
                    dest_host = _recv_exact(sock, dlen).decode("utf-8")
                port = int.from_bytes(_recv_exact(sock, 2), "big")
                seen["socks5_target"] = f"{dest_host}:{port}"
                domain = b"ok.local"
                sock.sendall(b"\x05\x00\x00\x03" + bytes([len(domain)]) + domain + b"\x00\x00")
                with socket.create_connection(("127.0.0.1", port), timeout=5) as up:
                    _pipe_sockets(sock, up)
            except OSError:
                pass

    class Socks4Handler(socketserver.BaseRequestHandler):
        def handle(self):
            sock = self.request
            try:
                head = _recv_exact(sock, 8)
                port = int.from_bytes(head[2:4], "big")

                def read_cstr():
                    out = bytearray()
                    while True:
                        b = _recv_exact(sock, 1)
                        if b == b"\x00":
                            return out.decode("utf-8")
                        out.extend(b)

                read_cstr()
                seen["socks4a_host"] = read_cstr()
                sock.sendall(b"\x00\x5a\x00\x00\x00\x00\x00\x00")
                with socket.create_connection(("127.0.0.1", port), timeout=5) as up:
                    _pipe_sockets(sock, up)
            except OSError:
                pass

    socks5 = ThreadedTCPServer(("127.0.0.1", 0), Socks5Handler)
    socks5_port = _start_server(socks5)
    socks4 = ThreadedTCPServer(("127.0.0.1", 0), Socks4Handler)
    socks4_port = _start_server(socks4)

    try:
        body = buonkuop_proxy.fetch_via_proxy(
            f"http://127.0.0.1:{target_port}/pclb/quantrac.aspx",
            f"http://alice:s3cr3t@127.0.0.1:{http_proxy_port}",
            timeout=5,
        )
        assert "BUÔN KUỐP" in body
        assert seen["http_auth"] == "Basic " + base64.b64encode(b"alice:s3cr3t").decode("ascii")

        with pytest.raises(RuntimeError, match="407"):
            buonkuop_proxy.fetch_via_proxy(
                "https://example.invalid:2016/pclb/quantrac.aspx",
                f"http://bob:pw@127.0.0.1:{http_proxy_port}",
                timeout=5,
            )
        assert seen["connect_path"] == "example.invalid:2016"
        assert seen["connect_auth"] == "Basic " + base64.b64encode(b"bob:pw").decode("ascii")

        body5 = buonkuop_proxy.fetch_via_proxy(
            f"http://mock.local:{target_port}/test",
            f"socks5h://u1:p1@127.0.0.1:{socks5_port}",
            timeout=5,
        )
        assert f"host=mock.local:{target_port}" in body5
        assert seen["socks5_auth"] == "u1:p1"
        assert seen["socks5_target"] == f"mock.local:{target_port}"

        body4 = buonkuop_proxy.fetch_via_proxy(
            f"http://s4.local:{target_port}/test",
            f"socks4a://127.0.0.1:{socks4_port}",
            timeout=5,
        )
        assert f"host=s4.local:{target_port}" in body4
        assert seen["socks4a_host"] == "s4.local"
    finally:
        _stop_server(socks4)
        _stop_server(socks5)
        _stop_server(http_proxy)
        _stop_server(target)


def test_failover_rejects_invalid_html_caches_winner_and_redacts_credentials(db_conn, tmp_path, monkeypatch):
    class TargetHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = '<h5 class="card-title">BUÔN KUỐP</h5>'.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    target = HTTPServer(("127.0.0.1", 0), TargetHandler)
    target_port = _start_server(target)
    counts = {"bogus": 0, "good": 0}

    class BogusProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            counts["bogus"] += 1
            body = b"<html><body>captive portal</body></html>"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    class GoodProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            counts["good"] += 1
            parsed = urlsplit(self.path)
            path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
            resp = httpx.get(f"http://127.0.0.1:{target_port}{path}")
            self.send_response(resp.status_code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(resp.content)))
            self.end_headers()
            self.wfile.write(resp.content)

        def log_message(self, *args):
            pass

    bogus_proxy = HTTPServer(("127.0.0.1", 0), BogusProxyHandler)
    bogus_port = _start_server(bogus_proxy)
    good_proxy = HTTPServer(("127.0.0.1", 0), GoodProxyHandler)
    good_port = _start_server(good_proxy)
    dead_port = _unused_port()

    try:
        proxy_file = tmp_path / "proxies.json"
        proxy_file.write_text(json.dumps([
            {"ip_address": "127.0.0.1", "port": dead_port, "protocols": ["HTTPS"], "country_code": "VN", "uptime": 100, "latency": 1, "is_working": True},
            {"ip_address": "127.0.0.1", "port": bogus_port, "protocols": ["HTTP"], "country_code": "VN", "uptime": 99, "latency": 1, "is_working": True},
            {"ip_address": "127.0.0.1", "port": good_port, "protocols": ["HTTP"], "country_code": "VN", "uptime": 98, "latency": 1, "is_working": True},
        ]), encoding="utf-8")

        html1 = buonkuop_proxy.fetch_text_with_failover(
            f"http://invalid.invalid:{target_port}/pclb/quantrac.aspx",
            conn=db_conn,
            proxies=[],
            proxy_file=str(proxy_file),
            direct_timeout=0.5,
            proxy_timeout=3.0,
            connect_timeout=2.0,
            concurrency=5,
            auto_refresh=False,
            validate=buonkuop._has_station_blocks,
        )
        assert "BUÔN KUỐP" in html1
        assert counts["bogus"] >= 1
        assert counts["good"] == 1
        cached = db_conn.execute(
            "SELECT value FROM collector_state WHERE key=?", (buonkuop_proxy.LAST_PROXY_KEY,)
        ).fetchone()[0]
        assert cached == f"http://127.0.0.1:{good_port}"

        bogus_before = counts["bogus"]
        html2 = buonkuop_proxy.fetch_text_with_failover(
            f"http://invalid.invalid:{target_port}/pclb/quantrac.aspx",
            conn=db_conn,
            proxies=[],
            proxy_file=str(proxy_file),
            direct_timeout=0.5,
            proxy_timeout=3.0,
            connect_timeout=2.0,
            concurrency=5,
            auto_refresh=False,
            validate=buonkuop._has_station_blocks,
        )
        assert "BUÔN KUỐP" in html2
        assert counts["good"] == 2
        assert counts["bogus"] == bogus_before

        # Credential masking & no persistence in collector_state
        db_conn.execute("DELETE FROM collector_state WHERE key=?", (buonkuop_proxy.LAST_PROXY_KEY,))
        db_conn.commit()
        monkeypatch.setattr(config, "BUONKUOP_PROXY", [f"http://secretuser:secretpass@127.0.0.1:{dead_port}"])
        monkeypatch.setattr(config, "BUONKUOP_PROXY_FILE", "")
        with pytest.raises(RuntimeError) as exc_info:
            buonkuop_proxy.fetch_text_with_failover(
                f"http://127.0.0.1:{dead_port}/pclb/quantrac.aspx",
                conn=db_conn,
                direct_timeout=1.0,
                explicit_timeout=1.5,
                connect_timeout=1.0,
                auto_refresh=False,
            )
        msg = str(exc_info.value)
        assert "thất bại" in msg
        assert "***@" in msg
        assert "secretuser" not in msg
        assert "secretpass" not in msg
        assert db_conn.execute(
            "SELECT value FROM collector_state WHERE key=?", (buonkuop_proxy.LAST_PROXY_KEY,)
        ).fetchone() is None
    finally:
        _stop_server(good_proxy)
        _stop_server(bogus_proxy)
        _stop_server(target)


def test_stalled_connect_times_out_and_online_refresh_recovers(db_conn, tmp_path):
    import time

    class ThreadedTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
        allow_reuse_address = True
        daemon_threads = True

    release = threading.Event()

    class StalledHandler(socketserver.BaseRequestHandler):
        def handle(self):
            release.wait(timeout=5)

    stalled = ThreadedTCPServer(("127.0.0.1", 0), StalledHandler)
    stalled_port = _start_server(stalled)

    class TargetHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            body = '<h5 class="card-title">BUÔN KUỐP</h5>'.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    target = HTTPServer(("127.0.0.1", 0), TargetHandler)
    target_port = _start_server(target)

    class OnlineProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802
            parsed = urlsplit(self.path)
            path = parsed.path + (f"?{parsed.query}" if parsed.query else "")
            resp = httpx.get(f"http://127.0.0.1:{target_port}{path}")
            self.send_response(resp.status_code)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(resp.content)))
            self.end_headers()
            self.wfile.write(resp.content)

        def log_message(self, *args):
            pass

    online_proxy = HTTPServer(("127.0.0.1", 0), OnlineProxyHandler)
    online_port = _start_server(online_proxy)
    dead_port = _unused_port()

    try:
        t0 = time.monotonic()
        with pytest.raises((OSError, TimeoutError, RuntimeError)):
            buonkuop_proxy.fetch_via_proxy(
                "https://example.invalid:2016/pclb/quantrac.aspx",
                f"http://127.0.0.1:{stalled_port}",
                timeout=0.6,
                connect_timeout=0.5,
            )
        elapsed = time.monotonic() - t0
        assert elapsed < 1.8

        proxy_file = tmp_path / "proxies.json"
        proxy_file.write_text(json.dumps([
            {"ip_address": "127.0.0.1", "port": dead_port, "protocols": ["HTTP"], "country_code": "VN", "uptime": 99, "latency": 1, "is_working": True},
        ]), encoding="utf-8")

        calls = {"refresh": 0}

        def fake_refresh():
            calls["refresh"] += 1
            return [f"http://127.0.0.1:{online_port}"]

        html = buonkuop_proxy.fetch_text_with_failover(
            f"http://invalid.invalid:{target_port}/pclb/quantrac.aspx",
            conn=db_conn,
            proxies=[],
            proxy_file=str(proxy_file),
            direct_timeout=0.4,
            proxy_timeout=2.0,
            connect_timeout=1.0,
            auto_refresh=True,
            fetch_online_proxies=fake_refresh,
            validate=buonkuop._has_station_blocks,
        )
        assert calls["refresh"] == 1
        assert "BUÔN KUỐP" in html
        cached = db_conn.execute(
            "SELECT value FROM collector_state WHERE key=?", (buonkuop_proxy.LAST_PROXY_KEY,)
        ).fetchone()[0]
        assert cached == f"http://127.0.0.1:{online_port}"
        recent = json.loads(db_conn.execute(
            "SELECT value FROM collector_state WHERE key=?", (buonkuop_proxy.RECENT_PROXIES_KEY,)
        ).fetchone()[0])
        assert recent == [f"http://127.0.0.1:{online_port}"]
    finally:
        release.set()
        _stop_server(online_proxy)
        _stop_server(target)
        _stop_server(stalled)


def test_parse_proxify_schema_and_load_multiple_proxy_files(tmp_path):
    proxify_json = json.dumps([
        {"ip": "10.1.1.1", "port": 8080, "protocol": "http", "ssl": True, "alive": True, "uptime": 50, "timeout": 500, "ip_data": {"countryCode": "VN"}},
        {"ip": "10.1.1.2", "port": 1080, "protocol": "socks5", "ssl": True, "alive": True, "uptime": 70, "timeout": 200, "ip_data": {"countryCode": "VN"}},
        {"ip": "10.1.1.3", "port": 8080, "protocol": "http", "ssl": False, "alive": True, "uptime": 99, "timeout": 100, "ip_data": {"countryCode": "VN"}},
        {"ip": "10.1.1.4", "port": 1080, "protocol": "socks5", "ssl": True, "alive": False, "uptime": 100, "timeout": 10, "ip_data": {"countryCode": "VN"}},
    ])
    assert buonkuop_proxy.parse_proxy_list_text(proxify_json) == [
        "http://10.1.1.1:8080",
        "socks5h://10.1.1.2:1080",
        "http://10.1.1.3:8080",
    ]

    f1 = tmp_path / "backup.json"
    f2 = tmp_path / "main.json"
    f1.write_text(proxify_json, encoding="utf-8")
    f2.write_text(json.dumps([
        {"ip_address": "10.1.1.2", "port": 1080, "protocols": ["SOCKS5"], "country_code": "VN", "uptime": 99, "latency": 1, "is_working": True},
        {"ip_address": "10.2.2.2", "port": 1080, "protocols": ["SOCKS5"], "country_code": "VN", "uptime": 90, "latency": 5, "is_working": True},
    ]), encoding="utf-8")

    _exp, pool = buonkuop_proxy.load_proxy_pool(proxies=[], proxy_file=f"{f1},{f2}")
    assert pool == [
        "http://10.1.1.1:8080",
        "socks5h://10.1.1.2:1080",
        "http://10.1.1.3:8080",
        "socks5h://10.2.2.2:1080",
    ]

    _exp_b, bundled = buonkuop_proxy.load_proxy_pool(proxies=[])
    assert len(bundled) > 340
    assert "socks5h://183.81.76.239:1080" in bundled
