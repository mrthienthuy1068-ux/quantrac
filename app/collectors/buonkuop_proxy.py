"""Vận chuyển HTTP/HTTPS qua proxy đa giao thức (HTTP/HTTPS CONNECT, SOCKS5/5h, SOCKS4/4a)
và cơ chế tự chuyển đổi dự phòng (failover) không cần thư viện ngoài cho nguồn Buôn Kuốp.
"""
import base64
import concurrent.futures
import gzip
import http.client
import ipaddress
import json
import math
import re
import socket
import ssl
import threading
import time
import zlib
from pathlib import Path
from urllib.parse import unquote, urljoin, urlsplit

import httpx

from .. import config

LAST_PROXY_KEY = "buonkuop:last_proxy"
RECENT_PROXIES_KEY = "buonkuop:recent_proxies"
MAX_RECENT_PROXIES = 5
PROXYSCRAPE_VN_URL = (
    "https://api.proxyscrape.com/v4/free-proxy-list/get"
    "?request=display_proxies&country=vn&format=json&timeout=10000"
)
GEONODE_VN_URL = (
    "https://proxylist.geonode.com/api/proxy-list"
    "?country=VN&limit=100&page=1&sort_by=lastChecked&sort_type=desc"
)
SUPPORTED_SCHEMES = {"http", "https", "socks5", "socks5h", "socks4", "socks4a"}
MAX_REDIRECTS = 5
MAX_BODY_BYTES = 10 * 1024 * 1024
MAX_CONNECT_HEADER_BYTES = 16 * 1024
REDIRECT_STATUSES = {301, 302, 303, 307, 308}

_CRED_RE = re.compile(r"([a-z][a-z0-9+.-]*://)[^/@\s]+@", re.I)


def _unbracket(host):
    s = str(host or "")
    return s[1:-1] if s.startswith("[") and s.endswith("]") else s


def _format_host_port(host, port):
    bare = _unbracket(host)
    return f"[{bare}]:{port}" if ":" in bare else f"{bare}:{port}"


def _default_port_for_scheme(scheme):
    if scheme == "https":
        return 443
    if scheme.startswith("socks"):
        return 1080
    return 80


def _target_port(parts):
    if parts.port is not None:
        return parts.port
    return 443 if parts.scheme.lower() == "https" else 80


def _target_authority(parts):
    host = parts.hostname or ""
    port = _target_port(parts)
    is_default = (parts.scheme.lower() == "https" and port == 443) or (
        parts.scheme.lower() == "http" and port == 80
    )
    if is_default:
        return f"[{host}]" if ":" in host else host
    return _format_host_port(host, port)


def normalize_proxy_url(raw):
    text = str(raw or "").strip()
    if not text:
        return None
    if not re.match(r"^[a-z][a-z0-9+.-]*://", text, flags=re.I):
        text = f"http://{text}"
    try:
        parts = urlsplit(text)
        port = parts.port
    except ValueError:
        return None
    scheme = parts.scheme.lower()
    if scheme not in SUPPORTED_SCHEMES:
        return None
    host = _unbracket(parts.hostname or "")
    if not host:
        return None
    if port is None:
        port = _default_port_for_scheme(scheme)
    if not (1 <= port <= 65535):
        return None
    auth = ""
    if parts.username is not None or parts.password is not None:
        user = parts.username or ""
        pwd = parts.password or ""
        auth = f"{user}:{pwd}@" if parts.password is not None else f"{user}@"
    return f"{scheme}://{auth}{_format_host_port(host, port)}"


def has_credentials(proxy_url):
    try:
        parts = urlsplit(str(proxy_url or ""))
        return parts.username is not None or parts.password is not None
    except ValueError:
        return False


def mask_proxy_url(proxy_url):
    text = str(proxy_url or "")
    try:
        parts = urlsplit(text)
        scheme = parts.scheme.lower()
        host = _unbracket(parts.hostname or "")
        if not scheme or not host:
            return _CRED_RE.sub(r"\1***@", text)
        port = parts.port if parts.port is not None else _default_port_for_scheme(scheme)
        prefix = "***@" if (parts.username is not None or parts.password is not None) else ""
        return f"{scheme}://{prefix}{_format_host_port(host, port)}"
    except ValueError:
        return _CRED_RE.sub(r"\1***@", text)


def _sanitize_error_text(text):
    return _CRED_RE.sub(r"\1***@", str(text or ""))


def _format_error(exc):
    return _sanitize_error_text(exc)


def _protocol_tier(is_vn, proto):
    base = 0 if is_vn else 4
    order = {"HTTPS": 0, "SOCKS5": 1, "HTTP": 2, "SOCKS4": 3}
    return base + order.get(proto, 99)


def _proxy_url_for_proto(host, port, proto):
    hp = _format_host_port(host, port)
    if proto in ("HTTPS", "HTTP"):
        return f"http://{hp}"
    if proto == "SOCKS5":
        return f"socks5h://{hp}"
    if proto == "SOCKS4":
        return f"socks4a://{hp}"
    return None


def _to_float(val, default):
    if isinstance(val, bool) or val is None:
        return default
    try:
        num = float(val)
        return num if math.isfinite(num) else default
    except (TypeError, ValueError):
        return default


def _rank_proxy_entries(entries):
    candidates = []
    for item in entries:
        if not isinstance(item, dict):
            continue
        if item.get("is_working") is False or item.get("alive") is False:
            continue
        host = str(item.get("ip_address") or item.get("ip") or item.get("host") or "").strip()
        raw_port = item.get("port")
        if isinstance(raw_port, bool):
            continue
        try:
            port = int(raw_port)
        except (TypeError, ValueError):
            continue
        if not host or not (1 <= port <= 65535):
            continue

        raw_protos = item.get("protocols")
        if isinstance(raw_protos, list):
            protos = [str(p or "").strip().upper() for p in raw_protos if str(p or "").strip()]
        elif item.get("protocol"):
            protos = [str(item["protocol"]).strip().upper()]
        else:
            protos = ["HTTP"]
        if item.get("ssl") is True and "HTTP" in protos and "HTTPS" not in protos:
            protos.append("HTTPS")

        ip_data = item.get("ip_data") if isinstance(item.get("ip_data"), dict) else {}
        country = str(
            item.get("country_code") or ip_data.get("countryCode") or item.get("country") or "VN"
        ).strip().upper()
        is_vn = country in ("VN", "VIETNAM")
        uptime = _to_float(item.get("uptime") if item.get("uptime") is not None else item.get("upTime"), 0.0)
        latency_raw = item.get("latency")
        if latency_raw is None:
            latency_raw = item.get("timeout")
        if latency_raw is None:
            latency_raw = item.get("average_timeout")
        latency = _to_float(latency_raw, float("inf"))

        for proto in protos:
            raw_url = _proxy_url_for_proto(host, port, proto)
            if not raw_url:
                continue
            url = normalize_proxy_url(raw_url)
            if not url:
                continue
            candidates.append((_protocol_tier(is_vn, proto), -uptime, latency, url))

    candidates.sort(key=lambda t: (t[0], t[1], t[2]))
    seen = set()
    out = []
    for _tier, _neg_up, _lat, url in candidates:
        if url in seen:
            continue
        seen.add(url)
        out.append(url)
    return out


def parse_online_proxy_feeds(proxyscrape_json=None, geonode_json=None):
    combined = []
    if isinstance(proxyscrape_json, dict) and isinstance(proxyscrape_json.get("proxies"), list):
        for item in proxyscrape_json["proxies"]:
            if not isinstance(item, dict):
                continue
            ip_data = item.get("ip_data") if isinstance(item.get("ip_data"), dict) else {}
            combined.append({
                "ip": item.get("ip"),
                "port": item.get("port"),
                "protocols": [item["protocol"]] if item.get("protocol") else [],
                "country_code": ip_data.get("countryCode") or item.get("country") or "VN",
                "uptime": item.get("uptime"),
                "latency": item.get("timeout"),
                "is_working": item.get("alive") is not False,
            })
    if isinstance(geonode_json, dict) and isinstance(geonode_json.get("data"), list):
        for item in geonode_json["data"]:
            if not isinstance(item, dict):
                continue
            combined.append({
                "ip": item.get("ip"),
                "port": item.get("port"),
                "protocols": item.get("protocols") if isinstance(item.get("protocols"), list) else [],
                "country_code": item.get("country") or "VN",
                "uptime": item.get("upTime"),
                "latency": item.get("latency"),
                "is_working": True,
            })
    return _rank_proxy_entries(combined)


def fetch_online_vn_proxies(timeout=8.0):
    def fetch_json(url):
        r = httpx.get(
            url,
            timeout=timeout,
            follow_redirects=True,
            headers={"User-Agent": config.HTTP_UA, "Accept": "application/json,text/plain,*/*"},
        )
        r.raise_for_status()
        return r.json()

    results = {"ps": None, "gn": None}
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        fut_ps = ex.submit(fetch_json, PROXYSCRAPE_VN_URL)
        fut_gn = ex.submit(fetch_json, GEONODE_VN_URL)
        for key, fut in (("ps", fut_ps), ("gn", fut_gn)):
            try:
                results[key] = fut.result()
            except Exception:  # noqa: BLE001
                results[key] = None
    return parse_online_proxy_feeds(proxyscrape_json=results["ps"], geonode_json=results["gn"])


def parse_proxy_list_text(text):
    trimmed = str(text or "").lstrip("\ufeff").strip()
    if not trimmed:
        return []

    if trimmed.startswith("["):
        try:
            parsed = json.loads(trimmed)
        except json.JSONDecodeError:
            return []
        if not isinstance(parsed, list):
            return []
        return _rank_proxy_entries(parsed)

    seen = set()
    out = []
    for line in trimmed.splitlines():
        clean = line.strip()
        if not clean or clean.startswith("#"):
            continue
        url = normalize_proxy_url(clean)
        if not url or url in seen:
            continue
        seen.add(url)
        out.append(url)
    return out


def load_proxy_pool(proxies=None, proxy_file=None):
    if proxies is None:
        raw_explicit = config.get_buonkuop_proxies()
    elif isinstance(proxies, str):
        raw_explicit = re.split(r"[,\n]+", proxies)
    else:
        raw_explicit = list(proxies)

    explicit_seen = set()
    explicit_proxies = []
    for item in raw_explicit:
        url = normalize_proxy_url(item)
        if not url or url in explicit_seen:
            continue
        explicit_seen.add(url)
        explicit_proxies.append(url)

    raw_files = config.get_buonkuop_proxy_file() if proxy_file is None else proxy_file
    if isinstance(raw_files, (list, tuple)):
        file_list = [str(f or "").strip() for f in raw_files if str(f or "").strip()]
    else:
        file_list = [f.strip() for f in re.split(r"[,\n]+", str(raw_files or "")) if f.strip()]
    file_seen = set()
    file_proxies = []
    for file_path in file_list:
        p = Path(file_path)
        if not p.exists():
            continue
        try:
            for url in parse_proxy_list_text(p.read_text(encoding="utf-8")):
                if url in file_seen:
                    continue
                file_seen.add(url)
                file_proxies.append(url)
        except OSError as exc:
            print(f"[buonkuop] Không đọc được danh sách proxy {file_path}: {_format_error(exc)}")
    return explicit_proxies, file_proxies


def _read_cached_proxy(conn):
    if conn is None:
        return None
    try:
        row = conn.execute("SELECT value FROM collector_state WHERE key=?", (LAST_PROXY_KEY,)).fetchone()
        return row[0] if row else None
    except Exception:  # noqa: BLE001
        return None


def _read_recent_proxies(conn):
    if conn is None:
        return []
    try:
        row = conn.execute("SELECT value FROM collector_state WHERE key=?", (RECENT_PROXIES_KEY,)).fetchone()
        if not row or not row[0]:
            return []
        parsed = json.loads(row[0])
        if not isinstance(parsed, list):
            return []
        out = []
        for item in parsed:
            u = normalize_proxy_url(item)
            if u and not has_credentials(u):
                out.append(u)
        return out[:MAX_RECENT_PROXIES]
    except Exception:  # noqa: BLE001
        return []


def _write_cached_proxy(conn, value):
    if conn is None or not value:
        return
    if value != "direct" and has_credentials(value):
        return
    try:
        with conn:
            conn.execute(
                """INSERT INTO collector_state (key, value) VALUES (?, ?)
                   ON CONFLICT(key) DO UPDATE SET value=excluded.value""",
                (LAST_PROXY_KEY, value),
            )
            if value != "direct":
                norm = normalize_proxy_url(value)
                if norm and not has_credentials(norm):
                    recent = [norm] + [p for p in _read_recent_proxies(conn) if p != norm]
                    conn.execute(
                        """INSERT INTO collector_state (key, value) VALUES (?, ?)
                           ON CONFLICT(key) DO UPDATE SET value=excluded.value""",
                        (RECENT_PROXIES_KEY, json.dumps(recent[:MAX_RECENT_PROXIES])),
                    )
    except Exception:  # noqa: BLE001
        pass


def _close_sock(sock):
    if sock is None:
        return
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    try:
        sock.close()
    except OSError:
        pass


def _register_sock(sock, active_sockets, sock_lock, cancel_event):
    if active_sockets is None or sock_lock is None:
        if cancel_event and cancel_event.is_set():
            _close_sock(sock)
            raise RuntimeError("Đã hủy kết nối proxy")
        return
    with sock_lock:
        if cancel_event and cancel_event.is_set():
            _close_sock(sock)
            raise RuntimeError("Đã hủy kết nối proxy")
        active_sockets.add(sock)


def _unregister_sock(sock, active_sockets, sock_lock):
    if sock is None or active_sockets is None or sock_lock is None:
        return
    with sock_lock:
        active_sockets.discard(sock)


def _check_cancelled(cancel_event):
    if cancel_event is not None and cancel_event.is_set():
        raise RuntimeError("Đã hủy kết nối proxy")


def _remaining_or_timeout(deadline):
    if deadline is None:
        return None
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("Proxy timeout")
    return max(0.05, left)


def _recv_exact(sock, count, cancel_event=None, deadline=None):
    buf = bytearray()
    while len(buf) < count:
        _check_cancelled(cancel_event)
        left = _remaining_or_timeout(deadline)
        if left is not None and sock.fileno() >= 0:
            sock.settimeout(left)
        chunk = sock.recv(count - len(buf))
        if not chunk:
            raise OSError("Proxy đóng kết nối đột ngột")
        buf.extend(chunk)
    return bytes(buf)


def _read_until_double_crlf(sock, max_bytes=MAX_CONNECT_HEADER_BYTES, cancel_event=None, deadline=None):
    # Read 1 byte at a time so we work on SSLSocket (no MSG_PEEK) and never over-read before TLS wrap.
    buf = bytearray()
    while True:
        _check_cancelled(cancel_event)
        left = _remaining_or_timeout(deadline)
        if left is not None and sock.fileno() >= 0:
            sock.settimeout(left)
        b = sock.recv(1)
        if not b:
            raise OSError("Proxy đóng kết nối đột ngột")
        buf.extend(b)
        if buf.endswith(b"\r\n\r\n"):
            return bytes(buf)
        if len(buf) > max_bytes:
            raise RuntimeError("Phản hồi proxy quá lớn")


def _proxy_auth_header(proxy_parts):
    if proxy_parts.username is None and proxy_parts.password is None:
        return None
    user = unquote(proxy_parts.username or "")
    pwd = unquote(proxy_parts.password or "")
    token = base64.b64encode(f"{user}:{pwd}".encode("utf-8")).decode("ascii")
    return f"Basic {token}"


def _open_http_connect_tunnel(sock, target_host, target_port_num, proxy_parts, cancel_event=None, deadline=None):
    authority = _format_host_port(target_host, target_port_num)
    lines = [f"CONNECT {authority} HTTP/1.1", f"Host: {authority}"]
    auth = _proxy_auth_header(proxy_parts)
    if auth:
        lines.append(f"Proxy-Authorization: {auth}")
    lines.extend(["Connection: close", "", ""])
    left = _remaining_or_timeout(deadline)
    if left is not None and sock.fileno() >= 0:
        sock.settimeout(left)
    sock.sendall("\r\n".join(lines).encode("latin-1"))
    header_bytes = _read_until_double_crlf(sock, cancel_event=cancel_event, deadline=deadline)
    status_line = header_bytes.decode("latin-1", errors="replace").split("\r\n", 1)[0]
    if not re.match(r"^HTTP/1\.[01]\s+200\b", status_line, flags=re.I):
        raise RuntimeError(f"Proxy CONNECT trả về: {status_line.strip() or 'không hợp lệ'}")


def _open_socks5_tunnel(sock, target_host, target_port_num, proxy_parts, cancel_event=None, deadline=None):
    has_auth = proxy_parts.username is not None or proxy_parts.password is not None
    sock.sendall(b"\x05\x02\x00\x02" if has_auth else b"\x05\x01\x00")
    greeting = _recv_exact(sock, 2, cancel_event, deadline)
    if greeting[0] != 0x05:
        raise RuntimeError("SOCKS5 phiên bản không hợp lệ")
    if greeting[1] == 0x02:
        user_b = unquote(proxy_parts.username or "").encode("utf-8")
        pass_b = unquote(proxy_parts.password or "").encode("utf-8")
        if len(user_b) > 255 or len(pass_b) > 255:
            raise RuntimeError("Thông tin xác thực SOCKS5 quá dài")
        sock.sendall(bytes([0x01, len(user_b)]) + user_b + bytes([len(pass_b)]) + pass_b)
        auth_res = _recv_exact(sock, 2, cancel_event, deadline)
        if auth_res != b"\x01\x00":
            raise RuntimeError("Xác thực SOCKS5 thất bại")
    elif greeting[1] != 0x00:
        raise RuntimeError(f"SOCKS5 từ chối phương thức xác thực ({greeting[1]})")

    bare = _unbracket(target_host)
    try:
        ip = ipaddress.ip_address(bare)
    except ValueError:
        ip = None

    if isinstance(ip, ipaddress.IPv4Address):
        addr = b"\x01" + ip.packed
    elif isinstance(ip, ipaddress.IPv6Address):
        addr = b"\x04" + ip.packed
    else:
        host_b = bare.encode("utf-8")
        if len(host_b) > 255:
            raise RuntimeError("Tên miền đích quá dài")
        addr = bytes([0x03, len(host_b)]) + host_b

    sock.sendall(b"\x05\x01\x00" + addr + target_port_num.to_bytes(2, "big"))
    head = _recv_exact(sock, 4, cancel_event, deadline)
    if head[0] != 0x05 or head[1] != 0x00:
        raise RuntimeError(f"SOCKS5 CONNECT thất bại (code={head[1]})")
    atyp = head[3]
    if atyp == 0x01:
        _recv_exact(sock, 6, cancel_event, deadline)
    elif atyp == 0x03:
        domain_len = _recv_exact(sock, 1, cancel_event, deadline)[0]
        _recv_exact(sock, domain_len + 2, cancel_event, deadline)
    elif atyp == 0x04:
        _recv_exact(sock, 18, cancel_event, deadline)
    else:
        raise RuntimeError(f"SOCKS5 ATYP không hỗ trợ ({atyp})")


def _open_socks4_tunnel(sock, target_host, target_port_num, proxy_parts, cancel_event=None, deadline=None):
    bare = _unbracket(target_host)
    user_b = unquote(proxy_parts.username or "").encode("utf-8")
    try:
        ip = ipaddress.IPv4Address(bare)
        ip_b = ip.packed
        domain_b = b""
    except ValueError:
        ip_b = b"\x00\x00\x00\x01"
        domain_b = bare.encode("utf-8") + b"\x00"

    req = b"\x04\x01" + target_port_num.to_bytes(2, "big") + ip_b + user_b + b"\x00" + domain_b
    sock.sendall(req)
    reply = _recv_exact(sock, 8, cancel_event, deadline)
    if reply[0] != 0x00 or reply[1] != 0x5A:
        raise RuntimeError(f"SOCKS4 CONNECT thất bại (code={reply[1]})")


class _PreconnectedHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock, host, port, timeout):
        super().__init__(host, port=port, timeout=timeout)
        self.sock = sock

    def connect(self):
        return None


def _decompress_body(raw, content_encoding):
    enc = str(content_encoding or "").strip().lower()
    if not enc or enc == "identity":
        return raw
    if enc in ("gzip", "x-gzip"):
        decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
        out = decomp.decompress(raw, MAX_BODY_BYTES + 1)
        if len(out) > MAX_BODY_BYTES:
            raise RuntimeError("Phản hồi vượt quá giới hạn 10 MB")
        return out + decomp.flush()
    if enc == "deflate":
        try:
            decomp = zlib.decompressobj(zlib.MAX_WBITS)
            out = decomp.decompress(raw, MAX_BODY_BYTES + 1)
            out += decomp.flush()
        except zlib.error:
            decomp = zlib.decompressobj(-zlib.MAX_WBITS)
            out = decomp.decompress(raw, MAX_BODY_BYTES + 1)
            out += decomp.flush()
        if len(out) > MAX_BODY_BYTES:
            raise RuntimeError("Phản hồi vượt quá giới hạn 10 MB")
        return out
    return raw


def _extract_charset(content_type):
    if not content_type:
        return "utf-8"
    m = re.search(r"charset=([^\s;\"']+)", content_type, flags=re.I)
    return m.group(1) if m else "utf-8"


def _fetch_via_proxy_once(
    target_url,
    proxy_url,
    *,
    headers=None,
    timeout=12.0,
    connect_timeout=6.0,
    cancel_event=None,
    active_sockets=None,
    sock_lock=None,
):
    target = urlsplit(target_url)
    t_scheme = target.scheme.lower()
    if t_scheme not in ("http", "https"):
        raise ValueError(f"Giao thức đích không hỗ trợ: {t_scheme}")

    normalized = normalize_proxy_url(proxy_url)
    if not normalized:
        raise ValueError("Địa chỉ proxy không hợp lệ")
    proxy = urlsplit(normalized)
    p_scheme = proxy.scheme.lower()
    p_host = _unbracket(proxy.hostname or "")
    p_port = proxy.port if proxy.port is not None else _default_port_for_scheme(p_scheme)
    t_host = _unbracket(target.hostname or "")
    t_port = _target_port(target)

    deadline = time.monotonic() + timeout

    def remaining():
        return max(0.25, deadline - time.monotonic())

    _check_cancelled(cancel_event)
    raw_sock = socket.create_connection((p_host, p_port), timeout=min(connect_timeout, remaining()))
    _register_sock(raw_sock, active_sockets, sock_lock, cancel_event)
    transport_sock = raw_sock
    conn = None

    try:
        raw_sock.settimeout(remaining())
        if p_scheme == "https":
            ctx = ssl.create_default_context()
            transport_sock = ctx.wrap_socket(raw_sock, server_hostname=p_host)
            _register_sock(transport_sock, active_sockets, sock_lock, cancel_event)
            transport_sock.settimeout(remaining())

        req_headers = {
            "User-Agent": config.HTTP_UA,
            "Accept-Language": "vi,en",
            "Accept-Encoding": "gzip, deflate",
            **(headers or {}),
            "Host": _target_authority(target),
            "Connection": "close",
        }
        req_path = target.path or "/"
        if target.query:
            req_path = f"{req_path}?{target.query}"
        conn_host, conn_port = t_host, t_port

        if p_scheme in ("http", "https"):
            if t_scheme == "https":
                _open_http_connect_tunnel(transport_sock, t_host, t_port, proxy, cancel_event, deadline)
                transport_sock.settimeout(remaining())
                ctx = ssl.create_default_context()
                tls_sock = ctx.wrap_socket(transport_sock, server_hostname=t_host)
                _register_sock(tls_sock, active_sockets, sock_lock, cancel_event)
                transport_sock = tls_sock
            else:
                req_path = target_url
                conn_host, conn_port = p_host, p_port
                auth = _proxy_auth_header(proxy)
                if auth:
                    req_headers["Proxy-Authorization"] = auth
        elif p_scheme in ("socks5", "socks5h"):
            _open_socks5_tunnel(transport_sock, t_host, t_port, proxy, cancel_event, deadline)
            if t_scheme == "https":
                transport_sock.settimeout(remaining())
                ctx = ssl.create_default_context()
                tls_sock = ctx.wrap_socket(transport_sock, server_hostname=t_host)
                _register_sock(tls_sock, active_sockets, sock_lock, cancel_event)
                transport_sock = tls_sock
        elif p_scheme in ("socks4", "socks4a"):
            _open_socks4_tunnel(transport_sock, t_host, t_port, proxy, cancel_event, deadline)
            if t_scheme == "https":
                transport_sock.settimeout(remaining())
                ctx = ssl.create_default_context()
                tls_sock = ctx.wrap_socket(transport_sock, server_hostname=t_host)
                _register_sock(tls_sock, active_sockets, sock_lock, cancel_event)
                transport_sock = tls_sock
        else:
            raise ValueError(f"Giao thức proxy không hỗ trợ: {p_scheme}")

        _check_cancelled(cancel_event)
        transport_sock.settimeout(remaining())
        conn = _PreconnectedHTTPConnection(transport_sock, conn_host, conn_port, remaining())
        conn.putrequest("GET", req_path, skip_host=True, skip_accept_encoding=True)
        for k, v in req_headers.items():
            conn.putheader(k, v)
        conn.endheaders()

        res = conn.getresponse()
        chunks = []
        total = 0
        while not res.isclosed():
            _check_cancelled(cancel_event)
            if transport_sock.fileno() >= 0:
                transport_sock.settimeout(remaining())
            chunk = res.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BODY_BYTES:
                raise RuntimeError("Phản hồi vượt quá giới hạn 10 MB")
            chunks.append(chunk)

        decoded = _decompress_body(b"".join(chunks), res.getheader("Content-Encoding"))
        charset = _extract_charset(res.getheader("Content-Type"))
        try:
            text = decoded.decode(charset, errors="replace")
        except LookupError:
            text = decoded.decode("utf-8", errors="replace")
        return res.status, res.getheader("Location"), text
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass
        _unregister_sock(transport_sock, active_sockets, sock_lock)
        _close_sock(transport_sock)
        if transport_sock is not raw_sock:
            _unregister_sock(raw_sock, active_sockets, sock_lock)
            _close_sock(raw_sock)


def fetch_via_proxy(
    target_url,
    proxy_url,
    *,
    headers=None,
    timeout=12.0,
    connect_timeout=6.0,
    cancel_event=None,
    active_sockets=None,
    sock_lock=None,
):
    current_url = target_url
    deadline = time.monotonic() + timeout
    for hop in range(MAX_REDIRECTS + 1):
        left = max(0.25, deadline - time.monotonic())
        status, location, text = _fetch_via_proxy_once(
            current_url,
            proxy_url,
            headers=headers,
            timeout=left,
            connect_timeout=min(connect_timeout, left),
            cancel_event=cancel_event,
            active_sockets=active_sockets,
            sock_lock=sock_lock,
        )
        if status in REDIRECT_STATUSES and location:
            if hop == MAX_REDIRECTS:
                raise RuntimeError("Quá nhiều lần chuyển hướng HTTP")
            next_url = urljoin(current_url, location)
            if urlsplit(next_url).scheme.lower() not in ("http", "https"):
                raise RuntimeError("Chuyển hướng tới giao thức không hỗ trợ")
            current_url = next_url
            continue
        if not (200 <= status < 300):
            raise RuntimeError(f"HTTP {status}")
        return text
    raise RuntimeError("Quá nhiều lần chuyển hướng HTTP")


def _fetch_direct_once(url, *, timeout=5.0, headers=None):
    req_headers = {
        "User-Agent": config.HTTP_UA,
        "Accept-Language": "vi,en",
        **(headers or {}),
    }
    resp = httpx.get(url, timeout=timeout, follow_redirects=True, headers=req_headers)
    resp.raise_for_status()
    resp.encoding = resp.encoding or "utf-8"
    return resp.text


def _validate_text(text, validate):
    if validate is not None and not validate(text):
        raise RuntimeError("Nội dung HTML trả về không có khối trạm hợp lệ")
    return text


def _race_pool(
    url,
    proxies,
    *,
    proxy_timeout=10.0,
    connect_timeout=4.0,
    validate=None,
    headers=None,
    concurrency=20,
    max_total_s=90.0,
):
    if not proxies:
        return None, None, 0, None

    cancel_event = threading.Event()
    active_sockets = set()
    sock_lock = threading.Lock()
    cursor_lock = threading.Lock()
    state = {"idx": 0, "attempts": 0, "last_err": None, "winner": None, "text": None}
    deadline = time.monotonic() + max_total_s
    worker_count = min(max(1, concurrency), len(proxies))

    def abort_all():
        cancel_event.set()
        with sock_lock:
            socks = list(active_sockets)
        for s in socks:
            _close_sock(s)

    def worker():
        while not cancel_event.is_set():
            left = deadline - time.monotonic()
            if left <= 0.3:
                return
            with cursor_lock:
                if state["idx"] >= len(proxies):
                    return
                proxy_url = proxies[state["idx"]]
                state["idx"] += 1
                state["attempts"] += 1
            attempt_timeout = min(proxy_timeout, left)
            try:
                text = fetch_via_proxy(
                    url,
                    proxy_url,
                    headers=headers,
                    timeout=attempt_timeout,
                    connect_timeout=min(connect_timeout, attempt_timeout),
                    cancel_event=cancel_event,
                    active_sockets=active_sockets,
                    sock_lock=sock_lock,
                )
                _validate_text(text, validate)
            except Exception as exc:  # noqa: BLE001
                if not cancel_event.is_set():
                    with cursor_lock:
                        state["last_err"] = f"{mask_proxy_url(proxy_url)}: {_format_error(exc)}"
                continue
            with cursor_lock:
                if state["winner"] is None:
                    state["winner"] = proxy_url
                    state["text"] = text
            abort_all()
            return

    executor = concurrent.futures.ThreadPoolExecutor(max_workers=worker_count)
    try:
        futures = [executor.submit(worker) for _ in range(worker_count)]
        for fut in concurrent.futures.as_completed(futures):
            try:
                fut.result()
            except Exception:  # noqa: BLE001
                pass
            if state["winner"] is not None:
                abort_all()
                return state["winner"], state["text"], state["attempts"], state["last_err"]
    finally:
        abort_all()
        executor.shutdown(wait=False, cancel_futures=True)

    return None, None, state["attempts"], state["last_err"]


def fetch_text_with_failover(
    url,
    *,
    conn=None,
    timeout=60,
    attempts=3,
    validate=None,
    headers=None,
    proxies=None,
    proxy_file=None,
    direct_timeout=4.0,
    proxy_timeout=10.0,
    explicit_timeout=20.0,
    connect_timeout=4.0,
    concurrency=20,
    max_total_s=90.0,
    auto_refresh=None,
    fetch_online_proxies=None,
    online_max_total_s=30.0,
    sleep_fn=time.sleep,
):
    if auto_refresh is None:
        auto_refresh = config.get_buonkuop_proxy_auto_refresh()
    if fetch_online_proxies is None:
        fetch_online_proxies = fetch_online_vn_proxies

    explicit_proxies, file_proxies = load_proxy_pool(proxies=proxies, proxy_file=proxy_file)
    has_any_proxy = bool(explicit_proxies or file_proxies)
    tried = set()
    direct_err = None
    last_proxy_err = None
    proxy_attempts = 0

    # 1. Explicit BUONKUOP_PROXY entries
    if explicit_proxies:
        per_proxy = 2 if len(explicit_proxies) == 1 else 1
        for proxy_url in explicit_proxies:
            tried.add(proxy_url)
            for _ in range(per_proxy):
                proxy_attempts += 1
                try:
                    text = _validate_text(
                        fetch_via_proxy(
                            url,
                            proxy_url,
                            headers=headers,
                            timeout=explicit_timeout,
                            connect_timeout=min(connect_timeout, explicit_timeout),
                        ),
                        validate,
                    )
                    _write_cached_proxy(conn, proxy_url)
                    print(f"[buonkuop] Thu thập thành công qua proxy {mask_proxy_url(proxy_url)}")
                    return text
                except Exception as exc:  # noqa: BLE001
                    last_proxy_err = f"{mask_proxy_url(proxy_url)}: {_format_error(exc)}"
    elif file_proxies:
        # 2a. Cached proxy from previous successful run
        cached = _read_cached_proxy(conn)
        if cached and cached != "direct":
            norm_cached = normalize_proxy_url(cached)
            if norm_cached:
                tried.add(norm_cached)
                proxy_attempts += 1
                try:
                    text = _validate_text(
                        fetch_via_proxy(
                            url,
                            norm_cached,
                            headers=headers,
                            timeout=proxy_timeout,
                            connect_timeout=min(connect_timeout, proxy_timeout),
                        ),
                        validate,
                    )
                    _write_cached_proxy(conn, norm_cached)
                    print(f"[buonkuop] Thu thập thành công qua proxy {mask_proxy_url(norm_cached)}")
                    return text
                except Exception as exc:  # noqa: BLE001
                    last_proxy_err = f"{mask_proxy_url(norm_cached)}: {_format_error(exc)}"

        # 2b. Remaining recent working proxies
        recent_remaining = [p for p in _read_recent_proxies(conn) if p not in tried]
        if recent_remaining:
            tried.update(recent_remaining)
            winner, text, tried_n, err = _race_pool(
                url,
                recent_remaining,
                proxy_timeout=proxy_timeout,
                connect_timeout=connect_timeout,
                validate=validate,
                headers=headers,
                concurrency=min(concurrency, len(recent_remaining)),
                max_total_s=proxy_timeout + 2.0,
            )
            proxy_attempts += tried_n
            if winner is not None:
                _write_cached_proxy(conn, winner)
                print(f"[buonkuop] Thu thập thành công qua proxy {mask_proxy_url(winner)}")
                return text
            if err is not None:
                last_proxy_err = err

    # 3. Direct fetch
    if not has_any_proxy:
        for i in range(attempts):
            try:
                text = _validate_text(_fetch_direct_once(url, timeout=timeout, headers=headers), validate)
                _write_cached_proxy(conn, "direct")
                return text
            except Exception as exc:  # noqa: BLE001
                direct_err = _format_error(exc)
                if i + 1 < attempts:
                    sleep_fn(2 * (i + 1))
        raise RuntimeError(f"GET {url} thất bại: {direct_err}")

    try:
        text = _validate_text(_fetch_direct_once(url, timeout=direct_timeout, headers=headers), validate)
        _write_cached_proxy(conn, "direct")
        return text
    except Exception as exc:  # noqa: BLE001
        direct_err = _format_error(exc)

    # 4. Sliding worker pool over remaining proxy pool
    deadline = time.monotonic() + max_total_s
    remaining_pool = [p for p in file_proxies if p not in tried]
    tried.update(remaining_pool)
    if remaining_pool:
        winner, text, tried_n, err = _race_pool(
            url,
            remaining_pool,
            proxy_timeout=proxy_timeout,
            connect_timeout=connect_timeout,
            validate=validate,
            headers=headers,
            concurrency=concurrency,
            max_total_s=max(0.5, deadline - time.monotonic()),
        )
        proxy_attempts += tried_n
        if winner is not None:
            _write_cached_proxy(conn, winner)
            print(f"[buonkuop] Thu thập thành công qua proxy {mask_proxy_url(winner)}")
            return text
        if err is not None:
            last_proxy_err = err

    # 5. Fallback: refresh VN proxy list online when static pool is exhausted
    if auto_refresh and not explicit_proxies and file_proxies:
        try:
            online = fetch_online_proxies()
            fresh_pool = []
            for raw in online or []:
                norm = normalize_proxy_url(raw)
                if norm and norm not in tried:
                    tried.add(norm)
                    fresh_pool.append(norm)
            if fresh_pool:
                winner, text, tried_n, err = _race_pool(
                    url,
                    fresh_pool,
                    proxy_timeout=proxy_timeout,
                    connect_timeout=connect_timeout,
                    validate=validate,
                    headers=headers,
                    concurrency=concurrency,
                    max_total_s=max(online_max_total_s, deadline - time.monotonic()),
                )
                proxy_attempts += tried_n
                if winner is not None:
                    _write_cached_proxy(conn, winner)
                    print(f"[buonkuop] Thu thập thành công qua proxy online {mask_proxy_url(winner)}")
                    return text
                if err is not None:
                    last_proxy_err = err
        except Exception as exc:  # noqa: BLE001
            last_proxy_err = f"online refresh: {_format_error(exc)}"

    parts = []
    if direct_err:
        parts.append(f"trực tiếp: {direct_err}")
    if proxy_attempts > 0:
        suffix = f", lỗi cuối: {last_proxy_err}" if last_proxy_err else ""
        parts.append(f"đã thử {proxy_attempts} proxy{suffix}")
    raise RuntimeError(f"GET {url} thất bại: {'; '.join(parts)}")
