"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");
const { createTempContext } = require("./helpers");
const { sendTestEmail } = require("../../node/alerts");
const { run } = require("../../node/collect");
const { summary } = require("../../node/queries");
const { SOURCE_LABELS } = require("../../node/metrics");

const user = "sender@example.invalid";
const recipient = "viewer@example.invalid";
const password = "private-test-smtp-password";

function unavailable() {
  throw new Error("source offline");
}

function setup(t) {
  const ctx = createTempContext();
  t.after(() => ctx.cleanup());
  const settings = {
    QUANTRAC_SMTP_HOST: "smtp.example.invalid",
    QUANTRAC_SMTP_PORT: "",
    QUANTRAC_SMTP_USER: user,
    QUANTRAC_SMTP_PASSWORD: password,
    QUANTRAC_ALERT_TO: recipient,
    QUANTRAC_ALERT_FROM: "",
  };
  for (const [key, value] of Object.entries(settings)) {
    const old = process.env[key];
    if (value) process.env[key] = value;
    else delete process.env[key];
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const logs = [];
  for (const method of ["log", "warn", "error"]) {
    t.mock.method(console, method, (...args) => logs.push(args.join(" ")));
  }
  const sendMail = t.mock.fn(async () => ({ accepted: [recipient] }));
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail, close() {} }));
  const collect = (collectors) => run({ sources: Object.keys(collectors), collectors });
  return { conn: ctx.conn, collect, sendMail, logs };
}

test("each source reports one outage and one recovery even without changes", async (t) => {
  const { conn, collect, sendMail } = setup(t);
  const healthy = { vrain: () => 0 };
  assert.deepEqual((await collect(healthy))[0].slice(1, 3), ["ok", 0]);
  assert.equal(sendMail.mock.callCount(), 0);
  const failed = { vrain: unavailable, vgtb: unavailable };
  await collect(failed);
  await collect(failed);
  assert.equal(sendMail.mock.callCount(), 2);
  for (const [index, source] of Object.keys(failed).entries()) {
    const message = sendMail.mock.calls[index].arguments[0];
    assert.equal(message.from, user);
    assert.equal(String(message.to), recipient);
    assert.ok(message.subject.includes(SOURCE_LABELS[source]));
    assert.match(message.subject, /cảnh báo/i);
  }

  const lastError = summary(conn).vrain.last_run;
  let duringRetry;
  function recover(db) {
    duringRetry = summary(db).vrain;
    return 0;
  }
  const results = await collect({ vrain: recover });
  assert.deepEqual(results[0].slice(1, 3), ["ok", 0]);
  assert.equal(duringRetry.last_run.status, "running");
  assert.deepEqual(duringRetry.active_error, lastError);
  assert.equal(summary(conn).vrain.active_error, null);
  assert.equal(summary(conn).vgtb.active_error.status, "error");
  await collect(healthy);
  assert.equal(sendMail.mock.callCount(), 3);
  const recovery = sendMail.mock.calls[2].arguments[0].subject;
  assert.ok(recovery.includes(SOURCE_LABELS.vrain));
  assert.match(recovery, /phục hồi/i);
  await collect({ vrain: unavailable });
  assert.equal(sendMail.mock.callCount(), 4);
  assert.match(sendMail.mock.calls[3].arguments[0].subject, /cảnh báo/i);
});

test("missing email configuration keeps the local alert", async (t) => {
  const { conn, collect, sendMail } = setup(t);
  delete process.env.QUANTRAC_ALERT_TO;
  await collect({ vrain: unavailable });
  assert.equal(sendMail.mock.callCount(), 0);
  assert.equal(summary(conn).vrain.active_error.status, "error");
});

test("only the safe HTTP error is included in the email", async (t) => {
  const { collect, sendMail } = setup(t);
  await collect({ vrain: () => { throw new Error("GET https://example.invalid/?key=private thất bại: HTTP 503"); } });
  const { text } = sendMail.mock.calls[0].arguments[0];
  assert.match(text, /HTTP 503/);
  assert.doesNotMatch(text, /private|example\.invalid/);
});

test("a second collector cannot duplicate an in-flight email or hide a recovery", async (t) => {
  const { collect, sendMail } = setup(t);
  let callsDuringDelivery;
  sendMail.mock.mockImplementationOnce(async () => {
    await collect({ vrain: unavailable });
    await collect({ vrain: () => 0 });
    callsDuringDelivery = sendMail.mock.callCount();
    return { accepted: [recipient] };
  });
  await collect({ vrain: unavailable });
  assert.equal(callsDuringDelivery, 1);
  assert.equal(sendMail.mock.callCount(), 2);
  assert.match(sendMail.mock.calls[1].arguments[0].subject, /phục hồi/i);
});

test("a test email uses the configured recipient and leaves collection history untouched", async (t) => {
  const { conn, sendMail } = setup(t);
  await sendTestEmail();
  assert.equal(sendMail.mock.callCount(), 1);
  const message = sendMail.mock.calls[0].arguments[0];
  assert.equal(message.to, recipient);
  assert.match(message.subject, /thư thử/i);
  assert.equal(conn.get("SELECT count(*) AS n FROM runs").n, 0);
  assert.equal(conn.get("SELECT count(*) AS n FROM collector_state").n, 0);
  delete process.env.QUANTRAC_ALERT_TO;
  await assert.rejects(sendTestEmail(), /QUANTRAC_ALERT_TO/);
  assert.equal(sendMail.mock.callCount(), 1);
});

test("failed delivery is retried without changing the collector result or exposing secrets", async (t) => {
  const { conn, collect, sendMail, logs } = setup(t);
  async function failedDelivery() {
    throw new Error(password);
  }
  sendMail.mock.mockImplementationOnce(failedDelivery);
  const [result] = await collect({ vrain: unavailable });
  assert.deepEqual(result.slice(1, 3), ["error", 0]);
  assert.match(result[3], /source offline/);
  await collect({ vrain: unavailable });
  assert.equal(sendMail.mock.callCount(), 2);
  sendMail.mock.mockImplementationOnce(failedDelivery);
  assert.deepEqual((await collect({ vrain: () => 0 }))[0].slice(1, 3), ["ok", 0]);
  assert.equal(sendMail.mock.callCount(), 3);
  assert.ok(!JSON.stringify([logs, summary(conn)]).includes(password));
});
