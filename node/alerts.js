"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const nodemailer = require("nodemailer");
const { SOURCE_LABELS } = require("./metrics");

const claimSql = fs.readFileSync(path.join(__dirname, "../app/claim_alert.sql"), "utf8");
const localTime = new Intl.DateTimeFormat("vi-VN", {
  timeZone: "Asia/Ho_Chi_Minh", hourCycle: "h23", hour: "2-digit", minute: "2-digit",
  year: "numeric", month: "2-digit", day: "2-digit",
});

function reason(message) {
  // Keep raw errors, URLs and credentials out of outgoing messages.
  const status = /\bHTTP\s+(\d{3})\b/i.exec(message);
  if (status) return "Nguồn trả về HTTP " + status[1] + ".";
  if (/số đo/i.test(message)) return "Nguồn chưa cung cấp số đo hợp lệ.";
  if (/timeout|timed out|kết nối|fetch failed|GET .*thất bại/i.test(message)) {
    return "Kết nối tới nguồn bị gián đoạn hoặc quá thời gian chờ.";
  }
  return "Xem chi tiết trong Nhật ký thu thập.";
}

async function deliver(recipient, subject, text) {
  if (!recipient) throw new Error("Thiếu QUANTRAC_ALERT_TO");
  const host = process.env.QUANTRAC_SMTP_HOST?.trim();
  const port = Number(process.env.QUANTRAC_SMTP_PORT || 465);
  const user = process.env.QUANTRAC_SMTP_USER?.trim();
  const pass = process.env.QUANTRAC_SMTP_PASSWORD;
  if (!host || !user || !pass || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Cấu hình SMTP chưa đầy đủ");
  }

  const transport = nodemailer.createTransport({
    host, port, auth: { user, pass },
    secure: port === 465,
    requireTLS: port !== 465,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  });
  try {
    const result = await transport.sendMail({
      from: process.env.QUANTRAC_ALERT_FROM?.trim() || user,
      to: recipient,
      subject: "[Quan trắc] " + subject,
      text,
    });
    if (!result.accepted?.length) throw new Error("Máy chủ từ chối địa chỉ nhận");
  } finally {
    transport.close();
  }
}

function sendTestEmail() {
  return deliver(process.env.QUANTRAC_ALERT_TO?.trim(), "Thư thử",
    "Bạn đã nhận được thư thử từ hệ thống cảnh báo quan trắc.");
}

function send(run, recipient) {
  const label = SOURCE_LABELS[run.source];
  const failed = run.status === "error";
  const event = failed ? "Cảnh báo" : "Phục hồi";
  const parts = localTime.formatToParts(new Date(run.finished_at));
  const { hour, minute, day, month, year } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const when = `${hour}:${minute} ngày ${day}/${month}/${year}`;
  const description = failed ? "Không lấy được số liệu từ" : "Đã thu thập lại được số liệu từ";
  let text = description + " " + label + " lúc " + when + " (giờ Việt Nam).";
  if (failed) text += "\n" + reason(run.message || "");
  return deliver(recipient, event + " – " + label, text);
}

function deliveryHint(error) {
  switch (error?.code) {
    case "EAUTH": return "Kiểm tra tài khoản và mật khẩu ứng dụng của hộp thư gửi.";
    case "ECONNECTION":
    case "ESOCKET":
    case "EDNS":
    case "ETIMEDOUT": return "Kiểm tra địa chỉ, cổng SMTP và kết nối ra ngoài.";
    case "EENVELOPE": return "Kiểm tra địa chỉ gửi và nhận.";
    default: return "Kiểm tra QUANTRAC_ALERT_TO và cấu hình SMTP.";
  }
}

async function notifySource(conn, source) {
  const recipient = process.env.QUANTRAC_ALERT_TO?.trim();
  if (!recipient) return;
  const key = "email:" + source + ":" + createHash("sha256").update(recipient).digest("hex");
  try {
    // Another run can finish while SMTP is in flight. Recheck after delivery.
    while (true) {
      const claim = conn.get(claimSql, key, source);
      if (!claim) return;
      const state = JSON.parse(claim.value);
      let delivered = state.sent;
      try {
        const run = conn.get("SELECT * FROM runs WHERE id=?", state.run_id);
        await send(run, recipient);
        delivered = run.status;
      } finally {
        conn.run(
          "UPDATE collector_state SET value=json_object('sent',?) WHERE key=? AND value=?",
          delivered, key, claim.value
        );
      }
    }
  } catch (error) {
    console.warn("Không gửi được email cho nguồn " + source + ". " + deliveryHint(error));
  }
}

if (require.main === module) {
  if (process.argv.length !== 3 || process.argv[2] !== "--test") {
    console.error("Dùng npm run alert:test để gửi một thư thử đến QUANTRAC_ALERT_TO.");
    process.exitCode = 1;
  } else {
    require("./config"); // Load the same .env settings as the scheduler.
    sendTestEmail().then(() => {
      console.log("Máy chủ email đã nhận thư thử. Hãy kiểm tra hộp thư đến và thư rác.");
    }).catch((error) => {
      console.error("Không gửi được thư thử. " + deliveryHint(error));
      process.exitCode = 1;
    });
  }
}

module.exports = { notifySource, sendTestEmail };
