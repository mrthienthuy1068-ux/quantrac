"use strict";
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const config = require("../../node/config");
const buonkuop = require("../../node/collectors/buonkuop");
const proxy = require("../../node/collectors/buonkuop-proxy");
const { createTempContext } = require("./helpers");

function vnDate(isoLocal) {
  return new Date(`${isoLocal}:00+07:00`);
}

test("parseTs handles spaces around colon and station rows", () => {
  const now = vnDate("2026-11-16T20:40");
  assert.equal(buonkuop.parseTs("16 / 11 20 : 30", now).ts, "2026-11-16 20:30");
  assert.equal(buonkuop.parseTs("16 / 11 19 : 45", now).ts, "2026-11-16 19:45");
});

test("ktvv station tables are identified as observation gauges", () => {
  assert.equal(buonkuop.COLUMNS["Mực nước (m)"][0], "water_level_m");
});

test("pump data rejects missing levels and accepts repeated zero", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  const now = vnDate("2026-12-07T08:15");
  function collectLevel(level) {
    const html = `
      <h5 class="card-title">Trạm bơm</h5>
      <table><tr><th>Ký hiệu</th><th>Tên trạm</th><th>Mực nước</th><th>Sân/đường</th></tr>
      <tr><td>TB1</td><td>Bơm Krông Ana</td><td>${level}</td><td>421,0</td></tr></table>`;
    return buonkuop.collect(ctx.conn, { now, fetchText: async () => html });
  }
  for (const invalid of ["-", "NaN"]) {
    await assert.rejects(collectLevel(invalid), /Buôn Kuốp không trả về số đo hợp lệ/);
  }
  assert.equal(ctx.conn.get("SELECT COUNT(*) AS n FROM stations").n, 0);
  assert.equal(await collectLevel("0"), 1);
  assert.equal(await collectLevel("0"), 0);
});

test("collect parses reservoir, TTV KTTV quarter-hour, and pump tables", async () => {
  const html = `
    <div class="card">
      <h5 class="card-title">BUÔN KUỐP</h5>
      <table>
        <tr><th>Thời gian</th><th>MNH</th><th>LLV</th><th>LLXT</th></tr>
        <tr><td>07 / 12 08 : 00</td><td>410,5</td><td>120</td><td>-</td></tr>
      </table>
    </div>
    <div class="card">
      <h5 class="card-title">TTV Bản Đôn</h5>
      <table>
        <tr><th>Thời gian</th><th>Mực nước (m)</th></tr>
        <tr><td>07 / 12 08 : 00</td><td>172,3</td></tr>
        <tr><td>07 / 12 08 : 15</td><td>172,4</td></tr>
      </table>
    </div>
    <div class="card">
      <h5 class="card-title">Trạm bơm</h5>
      <table>
        <tr><th>Ký hiệu</th><th>Tên trạm</th><th>Mực nước</th><th>Sân/đường</th></tr>
        <tr><td>TB1</td><td>Bơm Krông Ana</td><td>420,1</td><td>421,0</td></tr>
      </table>
    </div>
  `;
  const ctx = createTempContext();
  try {
    const changed = await buonkuop.collect(ctx.conn, {
      now: vnDate("2026-12-07T08:15"),
      fetchText: async () => html,
    });
    assert.equal(changed, 5);
    const rows = ctx.conn.all(
      "SELECT s.station, r.metric, r.value, r.value_text FROM readings r JOIN stations s ON s.id=r.station_id ORDER BY s.station, r.ts, r.metric"
    );
    assert.equal(rows.length, 5);
    assert.ok(rows.some((r) => r.station === "BUÔN KUỐP" && r.metric === "water_level_m" && r.value === 410.5));
    assert.ok(rows.some((r) => r.station === "TTV Bản Đôn" && r.value === 172.4));
    assert.ok(rows.some((r) => r.station === "Bơm Krông Ana" && r.value === 420.1 && r.value_text.includes("421,0")));
  } finally {
    ctx.cleanup();
  }
});

async function listenServer(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function getUnusedPort() {
  const s = net.createServer();
  const port = await listenServer(s);
  await closeServer(s);
  return port;
}

function makeSocketReader(socket) {
  let buf = Buffer.alloc(0);
  let ended = false;
  let waiter = null;
  function settle() {
    if (!waiter) return;
    if (buf.length >= waiter.n) {
      const w = waiter;
      waiter = null;
      const out = buf.subarray(0, w.n);
      buf = buf.subarray(w.n);
      w.resolve(out);
    } else if (ended) {
      const w = waiter;
      waiter = null;
      w.reject(new Error("unexpected eof"));
    }
  }
  function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    settle();
  }
  function onEnd() {
    ended = true;
    settle();
  }
  socket.on("data", onData);
  socket.on("end", onEnd);
  socket.on("close", onEnd);
  socket.on("error", onEnd);
  return {
    read(n) {
      if (buf.length >= n) {
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return Promise.resolve(out);
      }
      if (ended) return Promise.reject(new Error("unexpected eof"));
      return new Promise((resolve, reject) => {
        waiter = { n, resolve, reject };
      });
    },
    detach() {
      socket.removeListener("data", onData);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      socket.removeListener("error", onEnd);
      const rest = buf;
      buf = Buffer.alloc(0);
      return rest;
    },
  };
}

test("parseProxyListText filters, prioritizes VN HTTPS > SOCKS5 > HTTP > SOCKS4, sorts and deduplicates", () => {
  const jsonText = JSON.stringify([
    { ip_address: "1.1.1.1", port: 1080, protocols: ["SOCKS4"], country_code: "VN", uptime: 100, latency: 10, is_working: true },
    { ip_address: "2.2.2.2", port: 1080, protocols: ["SOCKS5"], country_code: "VN", uptime: 99, latency: 50, is_working: true },
    { ip_address: "3.3.3.3", port: 8080, protocols: ["HTTP"], country_code: "VN", uptime: 90, latency: 100, is_working: true },
    { ip_address: "4.4.4.4", port: 8080, protocols: ["HTTP", "HTTPS"], country_code: "VN", uptime: 95, latency: 200, is_working: true },
    { ip_address: "5.5.5.5", port: 8080, protocols: ["HTTPS"], country_code: "VN", uptime: 95, latency: 120, is_working: true },
    { ip_address: "6.6.6.6", port: 8080, protocols: ["HTTPS"], country_code: "US", uptime: 100, latency: 10, is_working: true },
    { ip_address: "7.7.7.7", port: 8080, protocols: ["HTTPS"], country_code: "VN", uptime: 100, latency: 1, is_working: false },
    { ip_address: "5.5.5.5", port: 8080, protocols: ["HTTP"], country_code: "VN", uptime: 50, latency: 900, is_working: true },
  ]);
  assert.deepEqual(proxy.parseProxyListText(jsonText), [
    "http://5.5.5.5:8080",
    "http://4.4.4.4:8080",
    "socks5h://2.2.2.2:1080",
    "http://3.3.3.3:8080",
    "socks4a://1.1.1.1:1080",
    "http://6.6.6.6:8080",
  ]);

  const plain = "# comment\n\nhttp://10.0.0.1:8080\n10.0.0.2:3128\nhttp://10.0.0.1:8080\nsocks5://10.0.0.3:1080\n";
  assert.deepEqual(proxy.parseProxyListText(plain), [
    "http://10.0.0.1:8080",
    "http://10.0.0.2:3128",
    "socks5://10.0.0.3:1080",
  ]);
});

test("fetchViaProxy works with local HTTP proxy and sends CONNECT + auth for HTTPS targets", async (t) => {
  let seenAuth = null;
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<h5 class="card-title">BUÔN KUỐP</h5>');
  });
  const targetPort = await listenServer(target);
  t.after(() => closeServer(target));

  let seenConnect = null;
  const httpProxy = http.createServer((req, res) => {
    seenAuth = req.headers["proxy-authorization"] || null;
    const u = new URL(req.url);
    const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(up);
  });
  httpProxy.on("connect", (req, clientSocket) => {
    seenConnect = { url: req.url, auth: req.headers["proxy-authorization"] || null };
    clientSocket.write("HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n");
    clientSocket.end();
  });
  const proxyPort = await listenServer(httpProxy);
  t.after(() => closeServer(httpProxy));

  const body = await proxy.fetchViaProxy(
    `http://127.0.0.1:${targetPort}/pclb/quantrac.aspx`,
    `http://alice:s3cr3t@127.0.0.1:${proxyPort}`,
    { timeout: 5000 }
  );
  assert.ok(body.includes("BUÔN KUỐP"));
  assert.equal(seenAuth, `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`);

  await assert.rejects(
    proxy.fetchViaProxy(
      "https://example.invalid:2016/pclb/quantrac.aspx",
      `http://bob:pw@127.0.0.1:${proxyPort}`,
      { timeout: 5000 }
    ),
    /407/
  );
  assert.deepEqual(seenConnect, {
    url: "example.invalid:2016",
    auth: `Basic ${Buffer.from("bob:pw").toString("base64")}`,
  });
});

test("fetchViaProxy works with local SOCKS5 (auth + variable ATYP reply) and SOCKS4a proxies", async (t) => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<h5 class="card-title">OK</h5> host=${req.headers.host}`);
  });
  const targetPort = await listenServer(target);
  t.after(() => closeServer(target));

  let socks5AuthSeen = null;
  let socks5TargetSeen = null;
  const socks5 = net.createServer(async (sock) => {
    const reader = makeSocketReader(sock);
    try {
      const head = await reader.read(2);
      const methods = await reader.read(head[1]);
      if (methods.includes(0x02)) {
        sock.write(Buffer.from([0x05, 0x02]));
        const verUlen = await reader.read(2);
        const user = (await reader.read(verUlen[1])).toString("utf8");
        const plen = (await reader.read(1))[0];
        const pass = (await reader.read(plen)).toString("utf8");
        socks5AuthSeen = `${user}:${pass}`;
        sock.write(Buffer.from([0x01, 0x00]));
      } else {
        sock.write(Buffer.from([0x05, 0x00]));
      }
      const reqHead = await reader.read(4);
      let destHost;
      if (reqHead[3] === 0x01) {
        const ip = await reader.read(4);
        destHost = [...ip].join(".");
      } else if (reqHead[3] === 0x03) {
        const len = (await reader.read(1))[0];
        destHost = (await reader.read(len)).toString("utf8");
      }
      const port = (await reader.read(2)).readUInt16BE(0);
      socks5TargetSeen = `${destHost}:${port}`;
      const rest = reader.detach();
      // Reply with variable-length ATYP=0x03 domain ("ok.local").
      const domain = Buffer.from("ok.local", "utf8");
      sock.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x03, domain.length]), domain, Buffer.from([0x00, 0x00])]));
      const upstream = net.connect(port, "127.0.0.1", () => {
        if (rest.length) upstream.write(rest);
      });
      sock.pipe(upstream).pipe(sock);
      upstream.on("error", () => sock.destroy());
      sock.on("error", () => upstream.destroy());
    } catch {
      reader.detach();
      sock.destroy();
    }
  });
  const socks5Port = await listenServer(socks5);
  t.after(() => closeServer(socks5));

  const body5 = await proxy.fetchViaProxy(
    `http://mock.local:${targetPort}/test`,
    `socks5h://u1:p1@127.0.0.1:${socks5Port}`,
    { timeout: 5000 }
  );
  assert.ok(body5.includes(`host=mock.local:${targetPort}`));
  assert.equal(socks5AuthSeen, "u1:p1");
  assert.equal(socks5TargetSeen, `mock.local:${targetPort}`);

  let socks4aHostSeen = null;
  const socks4 = net.createServer(async (sock) => {
    const reader = makeSocketReader(sock);
    try {
      const head = await reader.read(8);
      const port = head.readUInt16BE(2);
      // Read user NUL + domain NUL.
      const readCString = async () => {
        const bytes = [];
        while (true) {
          const b = (await reader.read(1))[0];
          if (b === 0) break;
          bytes.push(b);
        }
        return Buffer.from(bytes).toString("utf8");
      };
      await readCString();
      socks4aHostSeen = await readCString();
      const rest = reader.detach();
      sock.write(Buffer.from([0x00, 0x5a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
      const upstream = net.connect(port, "127.0.0.1", () => {
        if (rest.length) upstream.write(rest);
      });
      sock.pipe(upstream).pipe(sock);
      upstream.on("error", () => sock.destroy());
      sock.on("error", () => upstream.destroy());
    } catch {
      reader.detach();
      sock.destroy();
    }
  });
  const socks4Port = await listenServer(socks4);
  t.after(() => closeServer(socks4));

  const body4 = await proxy.fetchViaProxy(
    `http://s4.local:${targetPort}/test`,
    `socks4a://127.0.0.1:${socks4Port}`,
    { timeout: 5000 }
  );
  assert.ok(body4.includes(`host=s4.local:${targetPort}`));
  assert.equal(socks4aHostSeen, "s4.local");
});

test("failover rejects invalid 200 HTML, caches winning proxy, and reuses it on next call", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());

  const target = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<h5 class="card-title">BUÔN KUỐP</h5>');
  });
  const targetPort = await listenServer(target);
  t.after(() => closeServer(target));

  let bogusHits = 0;
  const bogusProxy = http.createServer((req, res) => {
    bogusHits += 1;
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>captive portal</body></html>");
  });
  const bogusPort = await listenServer(bogusProxy);
  t.after(() => closeServer(bogusProxy));

  let goodHits = 0;
  const goodProxy = http.createServer((req, res) => {
    goodHits += 1;
    const u = new URL(req.url);
    const up = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(up);
  });
  const goodPort = await listenServer(goodProxy);
  t.after(() => closeServer(goodProxy));

  const deadPort = await getUnusedPort();
  const proxyFile = path.join(ctx.tmpDir, "proxies.json");
  fs.writeFileSync(
    proxyFile,
    JSON.stringify([
      { ip_address: "127.0.0.1", port: deadPort, protocols: ["HTTPS"], country_code: "VN", uptime: 100, latency: 1, is_working: true },
      { ip_address: "127.0.0.1", port: bogusPort, protocols: ["HTTP"], country_code: "VN", uptime: 99, latency: 1, is_working: true },
      { ip_address: "127.0.0.1", port: goodPort, protocols: ["HTTP"], country_code: "VN", uptime: 98, latency: 1, is_working: true },
    ])
  );

  // Use an unreachable target host for direct fetch (via non-routable closed port).
  const targetUrl = `http://127.0.0.1:${targetPort}/pclb/quantrac.aspx`;
  // Wait: direct fetch to 127.0.0.1 would succeed! Use a bogus hostname that fails direct DNS
  // and let the local proxy rewrite to 127.0.0.1.
  const opts = {
    conn: ctx.conn,
    proxies: [],
    proxyFile,
    directTimeout: 500,
    proxyTimeout: 3000,
    connectTimeout: 2000,
    concurrency: 5,
    autoRefresh: false,
    validate: buonkuop.hasStationBlocks,
    logger: { log() {} },
  };
  const html1 = await proxy.fetchTextWithFailover(`http://invalid.invalid:${targetPort}/pclb/quantrac.aspx`, opts);
  assert.ok(html1.includes("BUÔN KUỐP"));
  assert.ok(bogusHits >= 1);
  assert.equal(goodHits, 1);
  assert.equal(
    ctx.conn.get("SELECT value FROM collector_state WHERE key=?", proxy.LAST_PROXY_KEY).value,
    `http://127.0.0.1:${goodPort}`
  );

  // Second call should hit the cached proxy directly and succeed without touching bogusProxy.
  const bogusBefore = bogusHits;
  const html2 = await proxy.fetchTextWithFailover(`http://invalid.invalid:${targetPort}/pclb/quantrac.aspx`, opts);
  assert.ok(html2.includes("BUÔN KUỐP"));
  assert.equal(goodHits, 2);
  assert.equal(bogusHits, bogusBefore);
  void targetUrl;
});

test("explicit proxy credentials are redacted from errors and never persisted in collector_state", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  const closedProxyPort = await getUnusedPort();
  const closedTargetPort = await getUnusedPort();

  const origProxy = config.BUONKUOP_PROXY;
  const origFile = config.BUONKUOP_PROXY_FILE;
  config.BUONKUOP_PROXY = [`http://secretuser:secretpass@127.0.0.1:${closedProxyPort}`];
  config.BUONKUOP_PROXY_FILE = "";
  t.after(() => {
    config.BUONKUOP_PROXY = origProxy;
    config.BUONKUOP_PROXY_FILE = origFile;
  });

  await assert.rejects(
    proxy.fetchTextWithFailover(`http://127.0.0.1:${closedTargetPort}/pclb/quantrac.aspx`, {
      conn: ctx.conn,
      directTimeout: 1000,
      explicitTimeout: 1500,
      connectTimeout: 1000,
      autoRefresh: false,
      logger: { log() {} },
    }),
    (err) => {
      assert.match(err.message, /thất bại/);
      assert.ok(err.message.includes("***@"), `expected masked credentials in: ${err.message}`);
      assert.ok(!err.message.includes("secretuser"));
      assert.ok(!err.message.includes("secretpass"));
      return true;
    }
  );
  assert.equal(
    ctx.conn.get("SELECT value FROM collector_state WHERE key=?", proxy.LAST_PROXY_KEY),
    null
  );
});

test("stalled CONNECT proxy rejects promptly within timeout instead of deadlocking", async (t) => {
  const sockets = new Set();
  const stalled = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => {});
    // Intentionally accept TCP and never reply to CONNECT.
  });
  const port = await listenServer(stalled);
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await closeServer(stalled);
  });

  const t0 = Date.now();
  await assert.rejects(
    proxy.fetchViaProxy("https://example.invalid:2016/pclb/quantrac.aspx", `http://127.0.0.1:${port}`, {
      timeout: 600,
      connectTimeout: 500,
    }),
    /timeout/i
  );
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `expected timeout < 1500ms, got ${elapsed}ms`);
});

test("abrupt TCP RST during race does not crash and working proxy still wins", async (t) => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<h5 class="card-title">BUÔN KUỐP</h5>');
  });
  const targetPort = await listenServer(target);
  t.after(() => closeServer(target));

  const rstProxy = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.resetAndDestroy?.();
    if (!sock.destroyed) sock.destroy();
  });
  const rstPort = await listenServer(rstProxy);
  t.after(() => closeServer(rstProxy));

  const goodProxy = http.createServer((req, res) => {
    const u = new URL(req.url);
    const up = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(up);
  });
  const goodPort = await listenServer(goodProxy);
  t.after(() => closeServer(goodProxy));

  const res = await proxy.racePool(
    `http://invalid.invalid:${targetPort}/pclb/quantrac.aspx`,
    [`http://127.0.0.1:${rstPort}`, `http://127.0.0.1:${goodPort}`],
    { proxyTimeout: 3000, connectTimeout: 2000, concurrency: 2, validate: buonkuop.hasStationBlocks }
  );
  assert.ok(res.winner);
  assert.equal(res.winner.proxyUrl, `http://127.0.0.1:${goodPort}`);
  assert.ok(res.winner.text.includes("BUÔN KUỐP"));
});

test("online auto-refresh fallback runs when static pool fails and caches winner", async (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());

  const target = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end('<h5 class="card-title">BUÔN KUỐP</h5>');
  });
  const targetPort = await listenServer(target);
  t.after(() => closeServer(target));

  const onlineProxy = http.createServer((req, res) => {
    const u = new URL(req.url);
    const up = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname }, (upRes) => {
      res.writeHead(upRes.statusCode, upRes.headers);
      upRes.pipe(res);
    });
    up.on("error", (err) => {
      res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(up);
  });
  const onlinePort = await listenServer(onlineProxy);
  t.after(() => closeServer(onlineProxy));

  const deadPort = await getUnusedPort();
  const proxyFile = path.join(ctx.tmpDir, "proxies.json");
  fs.writeFileSync(
    proxyFile,
    JSON.stringify([
      { ip_address: "127.0.0.1", port: deadPort, protocols: ["HTTP"], country_code: "VN", uptime: 99, latency: 1, is_working: true },
    ])
  );

  let refreshCalled = 0;
  const html = await proxy.fetchTextWithFailover(`http://invalid.invalid:${targetPort}/pclb/quantrac.aspx`, {
    conn: ctx.conn,
    proxies: [],
    proxyFile,
    directTimeout: 400,
    proxyTimeout: 2000,
    connectTimeout: 1000,
    autoRefresh: true,
    fetchOnlineProxies: async () => {
      refreshCalled += 1;
      return [`http://127.0.0.1:${onlinePort}`];
    },
    validate: buonkuop.hasStationBlocks,
    logger: { log() {} },
  });
  assert.equal(refreshCalled, 1);
  assert.ok(html.includes("BUÔN KUỐP"));
  assert.equal(
    ctx.conn.get("SELECT value FROM collector_state WHERE key=?", proxy.LAST_PROXY_KEY).value,
    `http://127.0.0.1:${onlinePort}`
  );
  assert.deepEqual(
    JSON.parse(ctx.conn.get("SELECT value FROM collector_state WHERE key=?", proxy.RECENT_PROXIES_KEY).value),
    [`http://127.0.0.1:${onlinePort}`]
  );
});

test("parseProxyListText supports Proxify schema and loadProxyPool merges multiple files in order", (t) => {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());

  const proxifyJson = JSON.stringify([
    { ip: "10.1.1.1", port: 8080, protocol: "http", ssl: true, alive: true, uptime: 50, timeout: 500, ip_data: { countryCode: "VN" } },
    { ip: "10.1.1.2", port: 1080, protocol: "socks5", ssl: true, alive: true, uptime: 70, timeout: 200, ip_data: { countryCode: "VN" } },
    { ip: "10.1.1.3", port: 8080, protocol: "http", ssl: false, alive: true, uptime: 99, timeout: 100, ip_data: { countryCode: "VN" } },
    { ip: "10.1.1.4", port: 1080, protocol: "socks5", ssl: true, alive: false, uptime: 100, timeout: 10, ip_data: { countryCode: "VN" } },
  ]);
  assert.deepEqual(proxy.parseProxyListText(proxifyJson), [
    "http://10.1.1.1:8080",
    "socks5h://10.1.1.2:1080",
    "http://10.1.1.3:8080",
  ]);

  const f1 = path.join(ctx.tmpDir, "backup.json");
  const f2 = path.join(ctx.tmpDir, "main.json");
  fs.writeFileSync(f1, proxifyJson);
  fs.writeFileSync(
    f2,
    JSON.stringify([
      { ip_address: "10.1.1.2", port: 1080, protocols: ["SOCKS5"], country_code: "VN", uptime: 99, latency: 1, is_working: true },
      { ip_address: "10.2.2.2", port: 1080, protocols: ["SOCKS5"], country_code: "VN", uptime: 90, latency: 5, is_working: true },
    ])
  );
  const pool = proxy.loadProxyPool({ proxies: [], proxyFile: `${f1},${f2}` });
  assert.deepEqual(pool.fileProxies, [
    "http://10.1.1.1:8080",
    "socks5h://10.1.1.2:1080",
    "http://10.1.1.3:8080",
    "socks5h://10.2.2.2:1080",
  ]);

  const bundled = proxy.loadProxyPool({ proxies: [] });
  assert.ok(bundled.fileProxies.length > 340, `expected >340 bundled proxies, got ${bundled.fileProxies.length}`);
  assert.ok(bundled.fileProxies.includes("socks5h://183.81.76.239:1080"));
});
