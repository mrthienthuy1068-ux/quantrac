"""Email the start and end of an outage, independently of the web process."""
import hashlib
import json
import logging
import os
import re
import smtplib
import ssl
from datetime import datetime
from email.message import EmailMessage
from pathlib import Path

from .metrics import SOURCE_LABELS
from .util import TZINFO

CLAIM_SQL = Path(__file__).with_name("claim_alert.sql").read_text(encoding="utf-8")
logger = logging.getLogger(__name__)


def _reason(message):
    # Collector exceptions can contain URLs, local paths or authentication details.
    status = re.search(r"\b(?:HTTP\s+|(?:server|client) error ')([1-5][0-9]{2})\b", message, re.I)
    if status:
        return f"Nguồn trả về HTTP {status[1]}."
    if "số đo" in message.lower():
        return "Nguồn chưa cung cấp số đo hợp lệ."
    if re.search(r"timeout|timed out|kết nối|fetch failed|GET .*thất bại", message, re.I):
        return "Kết nối tới nguồn bị gián đoạn hoặc quá thời gian chờ."
    return "Xem chi tiết trong Nhật ký thu thập."


def _deliver(recipient, subject, body):
    if not recipient:
        raise ValueError("Thiếu QUANTRAC_ALERT_TO")
    host = os.environ.get("QUANTRAC_SMTP_HOST", "").strip()
    port = int(os.environ.get("QUANTRAC_SMTP_PORT") or 465)
    user = os.environ.get("QUANTRAC_SMTP_USER", "").strip()
    password = os.environ.get("QUANTRAC_SMTP_PASSWORD")
    if not host or not user or not password or not 1 <= port <= 65535:
        raise ValueError("Cấu hình SMTP chưa đầy đủ")

    mail = EmailMessage()
    mail["From"] = os.environ.get("QUANTRAC_ALERT_FROM", "").strip() or user
    mail["To"] = recipient
    mail["Subject"] = f"[Quan trắc] {subject}"
    mail.set_content(body)
    context = ssl.create_default_context()
    if port == 465:
        server = smtplib.SMTP_SSL(host, port, timeout=10, context=context)
    else:
        server = smtplib.SMTP(host, port, timeout=10)
    with server:
        if port != 465:
            server.starttls(context=context)
        server.login(user, password)
        if server.send_message(mail):
            raise smtplib.SMTPException("Máy chủ từ chối địa chỉ nhận")


def send_test_email():
    _deliver(os.environ.get("QUANTRAC_ALERT_TO", "").strip(), "Thư thử",
             "Bạn đã nhận được thư thử từ hệ thống cảnh báo quan trắc.")


def _send(run, recipient):
    label = SOURCE_LABELS[run["source"]]
    failed = run["status"] == "error"
    event = "Cảnh báo" if failed else "Phục hồi"
    when = datetime.fromisoformat(run["finished_at"]).astimezone(TZINFO).strftime("%H:%M ngày %d/%m/%Y")
    text = "Không lấy được số liệu từ" if failed else "Đã thu thập lại được số liệu từ"
    body = f"{text} {label} lúc {when} (giờ Việt Nam)."
    if failed:
        body += "\n" + _reason(run["message"] or "")
    _deliver(recipient, f"{event} – {label}", body)


def notify_source(conn, source):
    recipient = os.environ.get("QUANTRAC_ALERT_TO", "").strip()
    if not recipient:
        return
    key = f"email:{source}:" + hashlib.sha256(recipient.encode()).hexdigest()
    try:
        # Recheck after sending in case a concurrent run finished during delivery.
        while True:
            with conn:
                claim = conn.execute(CLAIM_SQL, (key, source)).fetchone()
            if not claim:
                return
            state = json.loads(claim["value"])
            delivered = state["sent"]
            try:
                run = conn.execute("SELECT * FROM runs WHERE id=?", (state["run_id"],)).fetchone()
                _send(run, recipient)
                delivered = run["status"]
            finally:
                with conn:
                    conn.execute(
                        "UPDATE collector_state SET value=json_object('sent',?) WHERE key=? AND value=?",
                        (delivered, key, claim["value"]),
                    )
    except Exception as exc:
        logger.warning("Không gửi được email cho nguồn %s (%s). Kiểm tra cấu hình SMTP.", source, type(exc).__name__)


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Gửi một thư thử đến QUANTRAC_ALERT_TO")
    parser.add_argument("--test", action="store_true", required=True, help="Gửi thư thử")
    parser.parse_args()
    try:
        send_test_email()
    except Exception as exc:
        raise SystemExit(f"Không gửi được thư thử ({type(exc).__name__}). Kiểm tra QUANTRAC_ALERT_TO và SMTP.") from None
    print("Máy chủ email đã nhận thư thử. Hãy kiểm tra hộp thư đến và thư rác.")
