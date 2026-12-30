"use strict";

const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const tls = require("node:tls");
const zlib = require("node:zlib");

const config = require("../config");

const LAST_PROXY_KEY = "buonkuop:last_proxy";
const SUPPORTED_SCHEMES = new Set([
  "http:",
  "https:",
  "socks5:",
  "socks5h:",
  "socks4:",
  "socks4a:",
]);
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_CONNECT_HEADER_BYTES = 16 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function unbracketHost(hostname) {
  const s = String(hostname || "");
  return s.startsWith("[") && s.endsWith("]") ? s.slice(1, -1) : s;
}

function formatHostPort(hostname, port) {
  const bare = unbracketHost(hostname);
  return bare.includes(":") ? `[${bare}]:${port}` : `${bare}:${port}`;
}

function defaultPort(protocol) {
  return protocol === "https:" ? 443 : 80;
}

function targetPort(urlObj) {
  return urlObj.port ? Number(urlObj.port) : defaultPort(urlObj.protocol);
}

function normalizeProxyUrl(raw) {
  let text = String(raw || "").trim();
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    text = `http://${text}`;
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.toLowerCase();
  if (!SUPPORTED_SCHEMES.has(scheme)) return null;
  const host = unbracketHost(parsed.hostname);
  if (!host) return null;
  const port = parsed.port ? Number(parsed.port) : scheme === "https:" ? 443 : scheme.startsWith("socks") ? 1080 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  const auth =
    parsed.username || parsed.password
      ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ""}@`
      : "";
  return `${scheme}//${auth}${formatHostPort(host, port)}`;
}

function hasCredentials(proxyUrl) {
  try {
    const parsed = new URL(String(proxyUrl || ""));
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

function maskProxyUrl(proxyUrl) {
  const text = String(proxyUrl || "");
  try {
    const parsed = new URL(text);
    const scheme = parsed.protocol.toLowerCase();
    const host = unbracketHost(parsed.hostname);
    const port = parsed.port || (scheme === "https:" ? "443" : scheme.startsWith("socks") ? "1080" : "80");
    const prefix = parsed.username || parsed.password ? "***@" : "";
    return `${scheme}//${prefix}${formatHostPort(host, port)}`;
  } catch {
    return text.replace(/\/\/[^/@\s]+@/g, "//***@");
  }
}

function sanitizeErrorText(text) {
  return String(text || "").replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, "$1***@");
}

function formatFetchError(err) {
  if (!err) return "unknown error";
  const parts = [];
  const msg = err.message || String(err);
  if (msg) parts.push(sanitizeErrorText(msg));
  const cause = err.cause;
  if (cause) {
    const causeCode = cause.code ? String(cause.code) : "";
    const causeMsg = cause.message ? sanitizeErrorText(cause.message) : "";
    const detail = [causeCode, causeMsg].filter(Boolean).join(": ");
    if (detail && !parts[0]?.includes(detail)) {
      parts.push(detail);
    }
  }
  return parts.join(" (") + (parts.length > 1 ? ")" : "");
}

function protocolTier(isVn, proto) {
  const base = isVn ? 0 : 4;
  switch (proto) {
    case "HTTPS":
      return base + 0;
    case "HTTP":
      return base + 1;
    case "SOCKS5":
      return base + 2;
    case "SOCKS4":
      return base + 3;
    default:
      return 99;
  }
}

function proxyUrlForProto(host, port, proto) {
  const hp = formatHostPort(host, port);
  if (proto === "HTTPS" || proto === "HTTP") return `http://${hp}`;
  if (proto === "SOCKS5") return `socks5h://${hp}`;
  if (proto === "SOCKS4") return `socks4a://${hp}`;
  return null;
}

function parseProxyListText(text) {
  const trimmed = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];
    const candidates = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      if (item.is_working === false) continue;
      const host = String(item.ip_address ?? item.ip ?? item.host ?? "").trim();
      const port = Number(item.port);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;

      const rawProtos = Array.isArray(item.protocols)
        ? item.protocols
        : item.protocol
          ? [item.protocol]
          : ["HTTP"];
      const protos = rawProtos.map((p) => String(p || "").trim().toUpperCase()).filter(Boolean);
      const isVn = String(item.country_code || "").trim().toUpperCase() === "VN";
      const uptime = Number.isFinite(Number(item.uptime)) ? Number(item.uptime) : 0;
      const latency = Number.isFinite(Number(item.latency)) ? Number(item.latency) : Number.POSITIVE_INFINITY;

      for (const proto of protos) {
        const rawUrl = proxyUrlForProto(host, port, proto);
        if (!rawUrl) continue;
        const url = normalizeProxyUrl(rawUrl);
        if (!url) continue;
        candidates.push({
          url,
          tier: protocolTier(isVn, proto),
          uptime,
          latency,
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.uptime !== b.uptime) return b.uptime - a.uptime;
      return a.latency - b.latency;
    });

    const seen = new Set();
    const out = [];
    for (const c of candidates) {
      if (seen.has(c.url)) continue;
      seen.add(c.url);
      out.push(c.url);
    }
    return out;
  }

  const seen = new Set();
  const out = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith("#")) continue;
    const url = normalizeProxyUrl(clean);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

function loadProxyPool({ proxies, proxyFile } = {}) {
  const rawExplicit = proxies !== undefined ? proxies : config.BUONKUOP_PROXY;
  const explicitList = Array.isArray(rawExplicit)
    ? rawExplicit
    : String(rawExplicit || "").split(/[,\n]+/);
  const explicitSeen = new Set();
  const explicitProxies = [];
  for (const item of explicitList) {
    const url = normalizeProxyUrl(item);
    if (!url || explicitSeen.has(url)) continue;
    explicitSeen.add(url);
    explicitProxies.push(url);
  }

  const filePath = proxyFile !== undefined ? proxyFile : config.BUONKUOP_PROXY_FILE;
  let fileProxies = [];
  if (filePath && fs.existsSync(filePath)) {
    try {
      const content = fs.readFileSync(filePath, "utf8");
      fileProxies = parseProxyListText(content);
    } catch (err) {
      console.warn(`[buonkuop] Không đọc được danh sách proxy ${filePath}: ${formatFetchError(err)}`);
    }
  }
  return { explicitProxies, fileProxies };
}

function readCachedProxy(conn) {
  if (!conn) return null;
  try {
    const row = conn.get("SELECT value FROM collector_state WHERE key=?", LAST_PROXY_KEY);
    return row?.value || null;
  } catch {
    return null;
  }
}

function writeCachedProxy(conn, value) {
  if (!conn || !value) return;
  if (value !== "direct" && hasCredentials(value)) return;
  try {
    conn.run(
      `INSERT INTO collector_state (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      LAST_PROXY_KEY,
      value
    );
  } catch {
    // Ignore cache write errors; collection already succeeded.
  }
}

function makeAbortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason ? String(reason) : "Aborted");
  err.name = "AbortError";
  return err;
}

function createBufferedReader(socket, signal) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let failure = null;
  let waiter = null;

  function settle() {
    if (!waiter) return;
    const w = waiter;
    if (failure) {
      waiter = null;
      w.reject(failure);
      return;
    }
    if (w.type === "bytes" && buf.length >= w.count) {
      waiter = null;
      const chunk = buf.subarray(0, w.count);
      buf = buf.subarray(w.count);
      w.resolve(chunk);
      return;
    }
    if (w.type === "delim") {
      const idx = buf.indexOf(w.delim);
      if (idx >= 0) {
        waiter = null;
        const end = idx + w.delim.length;
        const chunk = buf.subarray(0, end);
        buf = buf.subarray(end);
        w.resolve(chunk);
        return;
      }
      if (buf.length > w.maxBytes) {
        waiter = null;
        w.reject(new Error("Phản hồi proxy quá lớn"));
        return;
      }
    }
    if (ended) {
      waiter = null;
      w.reject(new Error("Proxy đóng kết nối đột ngột"));
    }
  }

  function onData(chunk) {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    settle();
  }
  function onEnd() {
    ended = true;
    settle();
  }
  function onError(err) {
    failure = err || new Error("Lỗi socket proxy");
    settle();
  }
  function onAbort() {
    failure = makeAbortError(signal);
    settle();
  }

  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  socket.on("error", onError);
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    readBytes(count) {
      if (failure) return Promise.reject(failure);
      if (buf.length >= count) {
        const chunk = buf.subarray(0, count);
        buf = buf.subarray(count);
        return Promise.resolve(chunk);
      }
      if (ended) return Promise.reject(new Error("Proxy đóng kết nối đột ngột"));
      return new Promise((resolve, reject) => {
        waiter = { type: "bytes", count, resolve, reject };
      });
    },
    readUntil(delim, maxBytes = MAX_CONNECT_HEADER_BYTES) {
      if (failure) return Promise.reject(failure);
      const delimBuf = Buffer.isBuffer(delim) ? delim : Buffer.from(delim, "latin1");
      const idx = buf.indexOf(delimBuf);
      if (idx >= 0) {
        const end = idx + delimBuf.length;
        const chunk = buf.subarray(0, end);
        buf = buf.subarray(end);
        return Promise.resolve(chunk);
      }
      if (buf.length > maxBytes) return Promise.reject(new Error("Phản hồi proxy quá lớn"));
      if (ended) return Promise.reject(new Error("Proxy đóng kết nối đột ngột"));
      return new Promise((resolve, reject) => {
        waiter = { type: "delim", delim: delimBuf, maxBytes, resolve, reject };
      });
    },
    detach() {
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.removeListener("error", onError);
      if (signal) signal.removeEventListener("abort", onAbort);
      const leftover = buf;
      buf = Buffer.alloc(0);
      return leftover;
    },
  };
}

function encodeIpv6(ip) {
  let addr = ip.toLowerCase();
  const zoneIdx = addr.indexOf("%");
  if (zoneIdx >= 0) addr = addr.slice(0, zoneIdx);
  const parts = addr.split("::");
  let head = parts[0] ? parts[0].split(":") : [];
  let tail = parts.length > 1 && parts[1] ? parts[1].split(":") : [];

  const expandV4 = (arr) => {
    if (arr.length && arr[arr.length - 1].includes(".")) {
      const octets = arr.pop().split(".").map(Number);
      arr.push(((octets[0] << 8) | octets[1]).toString(16));
      arr.push(((octets[2] << 8) | octets[3]).toString(16));
    }
  };
  expandV4(head);
  expandV4(tail);

  const missing = 8 - head.length - tail.length;
  const groups = parts.length > 1 ? [...head, ...Array(missing).fill("0"), ...tail] : head;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    out.writeUInt16BE(parseInt(groups[i] || "0", 16), i * 2);
  }
  return out;
}

function connectSocket(host, port, { useTls = false, connectTimeout = 6000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError(signal));
      return;
    }
    const bareHost = unbracketHost(host);
    const socket = useTls
      ? tls.connect({
          host: bareHost,
          port,
          rejectUnauthorized: true,
          ...(net.isIP(bareHost) === 0 ? { servername: bareHost } : {}),
        })
      : net.connect({ host: bareHost, port });

    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error(`Connect timeout after ${connectTimeout}ms`));
    }, connectTimeout);
    timer.unref?.();

    const onAbort = () => finish(makeAbortError(signal));
    const onConnect = () => finish(null, socket);
    const onError = (err) => finish(err || new Error("Proxy connect error"));

    function finish(err, sock) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("error", onError);
      socket.removeListener(useTls ? "secureConnect" : "connect", onConnect);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(sock);
      }
    }

    socket.once(useTls ? "secureConnect" : "connect", onConnect);
    socket.once("error", onError);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function upgradeTls(socket, hostname, { timeoutMs = 12000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(makeAbortError(signal));
      return;
    }
    const bareHost = unbracketHost(hostname);
    const tlsSocket = tls.connect({
      socket,
      rejectUnauthorized: true,
      ...(net.isIP(bareHost) === 0 ? { servername: bareHost } : {}),
    });

    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error(`TLS handshake timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const onAbort = () => finish(makeAbortError(signal));
    const onSecure = () => finish(null, tlsSocket);
    const onError = (err) => finish(err || new Error("TLS handshake failed"));

    function finish(err, sock) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.removeListener("secureConnect", onSecure);
      tlsSocket.removeListener("error", onError);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (err) {
        tlsSocket.destroy();
        socket.destroy();
        reject(err);
      } else {
        resolve(sock);
      }
    }

    tlsSocket.once("secureConnect", onSecure);
    tlsSocket.once("error", onError);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function proxyAuthHeader(proxyObj) {
  if (!proxyObj.username && !proxyObj.password) return null;
  const user = decodeURIComponent(proxyObj.username || "");
  const pass = decodeURIComponent(proxyObj.password || "");
  return `Basic ${Buffer.from(`${user}:${pass}`, "utf8").toString("base64")}`;
}

async function openHttpConnectTunnel(socket, targetHost, targetPortNum, proxyObj, signal) {
  const reader = createBufferedReader(socket, signal);
  const authority = formatHostPort(targetHost, targetPortNum);
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  const auth = proxyAuthHeader(proxyObj);
  if (auth) lines.push(`Proxy-Authorization: ${auth}`);
  lines.push("Connection: close", "", "");
  socket.write(lines.join("\r\n"), "latin1");
  try {
    const headerBuf = await reader.readUntil("\r\n\r\n", MAX_CONNECT_HEADER_BYTES);
    const statusLine = headerBuf.toString("latin1").split("\r\n")[0] || "";
    if (!/^HTTP\/1\.[01]\s+200\b/i.test(statusLine)) {
      throw new Error(`Proxy CONNECT trả về: ${statusLine.trim() || "không hợp lệ"}`);
    }
    const leftover = reader.detach();
    if (leftover.length > 0) socket.unshift(leftover);
    return socket;
  } catch (err) {
    reader.detach();
    throw err;
  }
}

async function openSocks5Tunnel(socket, targetHost, targetPortNum, proxyObj, signal) {
  const reader = createBufferedReader(socket, signal);
  const hasAuth = Boolean(proxyObj.username || proxyObj.password);
  socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  try {
    const greeting = await reader.readBytes(2);
    if (greeting[0] !== 0x05) throw new Error("SOCKS5 phiên bản không hợp lệ");
    if (greeting[1] === 0x02) {
      const userBuf = Buffer.from(decodeURIComponent(proxyObj.username || ""), "utf8");
      const passBuf = Buffer.from(decodeURIComponent(proxyObj.password || ""), "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) {
        throw new Error("Thông tin xác thực SOCKS5 quá dài");
      }
      socket.write(Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ]));
      const authRes = await reader.readBytes(2);
      if (authRes[0] !== 0x01 || authRes[1] !== 0x00) {
        throw new Error("Xác thực SOCKS5 thất bại");
      }
    } else if (greeting[1] !== 0x00) {
      throw new Error(`SOCKS5 từ chối phương thức xác thực (${greeting[1]})`);
    }

    const bareHost = unbracketHost(targetHost);
    const ipKind = net.isIP(bareHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPortNum, 0);
    let addrPart;
    if (ipKind === 4) {
      addrPart = Buffer.from([0x01, ...bareHost.split(".").map(Number)]);
    } else if (ipKind === 6) {
      addrPart = Buffer.concat([Buffer.from([0x04]), encodeIpv6(bareHost)]);
    } else {
      const hostBuf = Buffer.from(bareHost, "utf8");
      if (hostBuf.length > 255) throw new Error("Tên miền đích quá dài");
      addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
    }
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

    const head = await reader.readBytes(4);
    if (head[0] !== 0x05 || head[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT thất bại (code=${head[1]})`);
    }
    const atyp = head[3];
    if (atyp === 0x01) {
      await reader.readBytes(6);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readBytes(1);
      await reader.readBytes(lenBuf[0] + 2);
    } else if (atyp === 0x04) {
      await reader.readBytes(18);
    } else {
      throw new Error(`SOCKS5 ATYP không hỗ trợ (${atyp})`);
    }
    const leftover = reader.detach();
    if (leftover.length > 0) socket.unshift(leftover);
    return socket;
  } catch (err) {
    reader.detach();
    throw err;
  }
}

async function openSocks4Tunnel(socket, targetHost, targetPortNum, proxyObj, signal) {
  const reader = createBufferedReader(socket, signal);
  const bareHost = unbracketHost(targetHost);
  const isV4 = net.isIP(bareHost) === 4;
  const userBuf = Buffer.from(decodeURIComponent(proxyObj.username || ""), "utf8");
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(targetPortNum, 0);
  const ipBuf = isV4 ? Buffer.from(bareHost.split(".").map(Number)) : Buffer.from([0x00, 0x00, 0x00, 0x01]);
  const parts = [Buffer.from([0x04, 0x01]), portBuf, ipBuf, userBuf, Buffer.from([0x00])];
  if (!isV4) {
    parts.push(Buffer.from(bareHost, "utf8"), Buffer.from([0x00]));
  }
  socket.write(Buffer.concat(parts));
  try {
    const reply = await reader.readBytes(8);
    if (reply[0] !== 0x00 || reply[1] !== 0x5a) {
      throw new Error(`SOCKS4 CONNECT thất bại (code=${reply[1]})`);
    }
    const leftover = reader.detach();
    if (leftover.length > 0) socket.unshift(leftover);
    return socket;
  } catch (err) {
    reader.detach();
    throw err;
  }
}

function decodeBody(buf, contentEncoding) {
  const enc = String(contentEncoding || "").trim().toLowerCase();
  if (!enc || enc === "identity") return buf;
  if (enc === "gzip" || enc === "x-gzip") {
    return zlib.gunzipSync(buf, { maxOutputLength: MAX_BODY_BYTES });
  }
  if (enc === "deflate") {
    try {
      return zlib.inflateSync(buf, { maxOutputLength: MAX_BODY_BYTES });
    } catch {
      return zlib.inflateRawSync(buf, { maxOutputLength: MAX_BODY_BYTES });
    }
  }
  return buf;
}

function doHttpRequest({ socket, hostname, port, path, headers, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      socket.destroy();
      reject(makeAbortError(signal));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error(`HTTP timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const agent = new http.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => socket;
    const req = http.request({
      hostname: unbracketHost(hostname),
      port,
      path,
      method: "GET",
      headers,
      agent,
    });

    const onAbort = () => finish(makeAbortError(signal));

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      agent.destroy();
      if (err) {
        req.destroy();
        socket.destroy();
        reject(err);
      } else {
        resolve(value);
      }
    }

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => finish(err || new Error("HTTP request failed")));
    req.on("response", (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          res.destroy();
          finish(new Error("Phản hồi vượt quá giới hạn 10 MB"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("error", (err) => finish(err));
      res.on("end", () => {
        try {
          const raw = Buffer.concat(chunks);
          const decoded = decodeBody(raw, res.headers["content-encoding"]);
          finish(null, {
            statusCode: res.statusCode || 0,
            headers: res.headers,
            text: decoded.toString("utf8"),
          });
        } catch (err) {
          finish(err);
        }
      });
    });
    req.end();
  });
}

async function fetchViaProxyOnce(targetUrl, proxyUrl, opts = {}) {
  const {
    headers = {},
    timeout = 12_000,
    connectTimeout = 6_000,
    signal = null,
  } = opts;

  const target = new URL(targetUrl);
  if (target.protocol !== "https:" && target.protocol !== "http:") {
    throw new Error(`Giao thức đích không hỗ trợ: ${target.protocol}`);
  }
  const normalized = normalizeProxyUrl(proxyUrl);
  if (!normalized) throw new Error("Địa chỉ proxy không hợp lệ");
  const proxyObj = new URL(normalized);
  const proxyScheme = proxyObj.protocol.toLowerCase();
  const proxyHost = unbracketHost(proxyObj.hostname);
  const proxyPort = proxyObj.port
    ? Number(proxyObj.port)
    : proxyScheme === "https:"
      ? 443
      : proxyScheme.startsWith("socks")
        ? 1080
        : 80;

  const deadline = Date.now() + timeout;
  const remainingMs = () => Math.max(250, deadline - Date.now());
  const sock = await connectSocket(proxyHost, proxyPort, {
    useTls: proxyScheme === "https:",
    connectTimeout: Math.min(connectTimeout, remainingMs()),
    signal,
  });

  const tHost = unbracketHost(target.hostname);
  const tPort = targetPort(target);
  const reqHeaders = {
    "User-Agent": config.HTTP_UA,
    "Accept-Language": "vi,en",
    "Accept-Encoding": "gzip, deflate",
    ...headers,
    Host: target.host,
    Connection: "close",
  };

  let transportSock = sock;
  let reqPath = `${target.pathname || "/"}${target.search || ""}`;
  let connHost = tHost;
  let connPort = tPort;

  try {
    if (proxyScheme === "http:" || proxyScheme === "https:") {
      if (target.protocol === "https:") {
        await openHttpConnectTunnel(sock, tHost, tPort, proxyObj, signal);
        transportSock = await upgradeTls(sock, tHost, {
          timeoutMs: remainingMs(),
          signal,
        });
      } else {
        reqPath = target.toString();
        connHost = proxyHost;
        connPort = proxyPort;
        const auth = proxyAuthHeader(proxyObj);
        if (auth) reqHeaders["Proxy-Authorization"] = auth;
      }
    } else if (proxyScheme === "socks5:" || proxyScheme === "socks5h:") {
      await openSocks5Tunnel(sock, tHost, tPort, proxyObj, signal);
      if (target.protocol === "https:") {
        transportSock = await upgradeTls(sock, tHost, {
          timeoutMs: remainingMs(),
          signal,
        });
      }
    } else if (proxyScheme === "socks4:" || proxyScheme === "socks4a:") {
      await openSocks4Tunnel(sock, tHost, tPort, proxyObj, signal);
      if (target.protocol === "https:") {
        transportSock = await upgradeTls(sock, tHost, {
          timeoutMs: remainingMs(),
          signal,
        });
      }
    } else {
      throw new Error(`Giao thức proxy không hỗ trợ: ${proxyScheme}`);
    }

    return await doHttpRequest({
      socket: transportSock,
      hostname: connHost,
      port: connPort,
      path: reqPath,
      headers: reqHeaders,
      timeoutMs: remainingMs(),
      signal,
    });
  } catch (err) {
    transportSock.destroy();
    if (transportSock !== sock) sock.destroy();
    throw err;
  }
}

async function fetchViaProxy(targetUrl, proxyUrl, opts = {}) {
  let currentUrl = targetUrl;
  const deadline = Date.now() + (opts.timeout ?? 12_000);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const remaining = Math.max(250, deadline - Date.now());
    const res = await fetchViaProxyOnce(currentUrl, proxyUrl, { ...opts, timeout: remaining });
    if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location) {
      if (hop === MAX_REDIRECTS) throw new Error("Quá nhiều lần chuyển hướng HTTP");
      const next = new URL(res.headers.location, currentUrl);
      if (next.protocol !== "https:" && next.protocol !== "http:") {
        throw new Error(`Chuyển hướng tới giao thức không hỗ trợ: ${next.protocol}`);
      }
      currentUrl = next.toString();
      continue;
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`HTTP ${res.statusCode}`);
    }
    return res.text;
  }
  throw new Error("Quá nhiều lần chuyển hướng HTTP");
}

async function fetchDirectOnce(url, { timeout = 5000, headers = {} } = {}) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(timeout),
    headers: {
      "User-Agent": config.HTTP_UA,
      "Accept-Language": "vi,en",
      ...headers,
    },
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }
  return await response.text();
}

function validateText(text, validate) {
  if (typeof validate === "function" && !validate(text)) {
    throw new Error("Nội dung HTML trả về không có khối trạm hợp lệ");
  }
  return text;
}

async function raceWave(url, proxies, { proxyTimeout, connectTimeout, validate, headers }) {
  const controller = new AbortController();
  let lastErr = null;
  let attempts = 0;

  try {
    return await new Promise((resolve, reject) => {
      let remaining = proxies.length;
      let won = false;
      for (const proxyUrl of proxies) {
        attempts += 1;
        fetchViaProxy(url, proxyUrl, {
          timeout: proxyTimeout,
          connectTimeout,
          headers,
          signal: controller.signal,
        })
          .then((text) => validateText(text, validate))
          .then((text) => {
            if (won) return;
            won = true;
            controller.abort(new Error("Another proxy won"));
            resolve({ proxyUrl, text, attempts });
          })
          .catch((err) => {
            if (won) return;
            lastErr = err;
            remaining -= 1;
            if (remaining === 0) {
              reject({ err: lastErr, attempts });
            }
          });
      }
    });
  } finally {
    controller.abort();
  }
}

async function fetchTextWithFailover(url, opts = {}) {
  const {
    conn = null,
    timeout = 60_000,
    attempts = 3,
    sleepFn = sleep,
    validate = null,
    headers = {},
    proxies,
    proxyFile,
    directTimeout = 5_000,
    proxyTimeout = 12_000,
    explicitTimeout = 20_000,
    connectTimeout = 6_000,
    concurrency = 10,
    maxTotalMs = 90_000,
    logger = console,
  } = opts;

  const { explicitProxies, fileProxies } = loadProxyPool({ proxies, proxyFile });
  const hasAnyProxy = explicitProxies.length > 0 || fileProxies.length > 0;
  let directErr = null;
  let lastProxyErr = null;
  let proxyAttempts = 0;

  // 1. Explicit BUONKUOP_PROXY entries
  if (explicitProxies.length > 0) {
    const perProxyAttempts = explicitProxies.length === 1 ? 2 : 1;
    for (const proxyUrl of explicitProxies) {
      for (let a = 0; a < perProxyAttempts; a++) {
        proxyAttempts += 1;
        try {
          const text = validateText(
            await fetchViaProxy(url, proxyUrl, { timeout: explicitTimeout, connectTimeout, headers }),
            validate
          );
          writeCachedProxy(conn, proxyUrl);
          logger?.log?.(`[buonkuop] Thu thập thành công qua proxy ${maskProxyUrl(proxyUrl)}`);
          return text;
        } catch (err) {
          lastProxyErr = `${maskProxyUrl(proxyUrl)}: ${formatFetchError(err)}`;
        }
      }
    }
  } else if (fileProxies.length > 0) {
    // 2. Cached proxy from previous successful run
    const cached = readCachedProxy(conn);
    if (cached && cached !== "direct") {
      const normalizedCached = normalizeProxyUrl(cached);
      if (normalizedCached) {
        proxyAttempts += 1;
        try {
          const text = validateText(
            await fetchViaProxy(url, normalizedCached, { timeout: proxyTimeout, connectTimeout, headers }),
            validate
          );
          writeCachedProxy(conn, normalizedCached);
          logger?.log?.(`[buonkuop] Thu thập thành công qua proxy ${maskProxyUrl(normalizedCached)}`);
          return text;
        } catch (err) {
          lastProxyErr = `${maskProxyUrl(normalizedCached)}: ${formatFetchError(err)}`;
        }
      }
    }
  }

  // 3. Direct fetch (full retries when no proxies configured; fast probe when proxies exist)
  if (!hasAnyProxy) {
    for (let i = 0; i < attempts; i++) {
      try {
        const text = validateText(await fetchDirectOnce(url, { timeout, headers }), validate);
        writeCachedProxy(conn, "direct");
        return text;
      } catch (err) {
        directErr = formatFetchError(err);
        if (i + 1 < attempts) {
          await sleepFn(2000 * (i + 1));
        }
      }
    }
    throw new Error(`GET ${url} thất bại: ${directErr}`);
  }

  try {
    const text = validateText(await fetchDirectOnce(url, { timeout: directTimeout, headers }), validate);
    writeCachedProxy(conn, "direct");
    return text;
  } catch (err) {
    directErr = formatFetchError(err);
  }

  // 4. Parallel waves over remaining file proxy pool
  const cached = readCachedProxy(conn);
  const normalizedCached = cached && cached !== "direct" ? normalizeProxyUrl(cached) : null;
  const skipSet = new Set(explicitProxies);
  if (normalizedCached && explicitProxies.length === 0) skipSet.add(normalizedCached);
  const remainingPool = fileProxies.filter((p) => !skipSet.has(p));

  const deadline = Date.now() + maxTotalMs;
  for (let i = 0; i < remainingPool.length; i += concurrency) {
    const leftMs = deadline - Date.now();
    if (leftMs <= 500) break;
    const wave = remainingPool.slice(i, i + concurrency);
    const waveTimeout = Math.min(proxyTimeout, leftMs);
    try {
      const winner = await raceWave(url, wave, {
        proxyTimeout: waveTimeout,
        connectTimeout: Math.min(connectTimeout, waveTimeout),
        validate,
        headers,
      });
      proxyAttempts += winner.attempts;
      writeCachedProxy(conn, winner.proxyUrl);
      logger?.log?.(`[buonkuop] Thu thập thành công qua proxy ${maskProxyUrl(winner.proxyUrl)}`);
      return winner.text;
    } catch (waveFail) {
      proxyAttempts += waveFail.attempts || wave.length;
      lastProxyErr = formatFetchError(waveFail.err);
    }
  }

  const parts = [];
  if (directErr) parts.push(`trực tiếp: ${directErr}`);
  if (proxyAttempts > 0) {
    parts.push(`đã thử ${proxyAttempts} proxy${lastProxyErr ? `, lỗi cuối: ${lastProxyErr}` : ""}`);
  }
  throw new Error(`GET ${url} thất bại: ${parts.join("; ")}`);
}

module.exports = {
  LAST_PROXY_KEY,
  normalizeProxyUrl,
  hasCredentials,
  maskProxyUrl,
  formatFetchError,
  parseProxyListText,
  loadProxyPool,
  fetchViaProxy,
  fetchTextWithFailover,
};
