import smtplib
from unittest.mock import MagicMock

import pytest

from app import alerts, collect, queries
from app.metrics import SOURCE_LABELS

USER = "sender@example.invalid"
RECIPIENT = "viewer@example.invalid"
PASSWORD = "private-test-smtp-password"


def unavailable(conn, run_id):
    raise RuntimeError("source offline")


def unchanged(conn, run_id):
    return 0


@pytest.fixture
def smtp(monkeypatch):
    monkeypatch.setenv("QUANTRAC_SMTP_HOST", "smtp.example.invalid")
    monkeypatch.setenv("QUANTRAC_SMTP_USER", USER)
    monkeypatch.setenv("QUANTRAC_SMTP_PASSWORD", PASSWORD)
    monkeypatch.setenv("QUANTRAC_ALERT_TO", RECIPIENT)
    monkeypatch.delenv("QUANTRAC_SMTP_PORT", raising=False)
    monkeypatch.delenv("QUANTRAC_ALERT_FROM", raising=False)
    monkeypatch.setattr(collect, "SOURCES", {"vrain": unavailable, "vgtb": unavailable})
    server = MagicMock()
    server.return_value.__enter__.return_value = server.return_value
    server.return_value.send_message.return_value = {}
    monkeypatch.setattr(smtplib, "SMTP_SSL", server)
    return server.return_value


def test_one_alert_per_outage_and_recovery_even_without_changes(db_conn, smtp, monkeypatch):
    monkeypatch.setitem(collect.SOURCES, "vrain", unchanged)
    assert collect.run(sources=["vrain"])[0][1:3] == ("ok", 0)
    smtp.send_message.assert_not_called()

    monkeypatch.setitem(collect.SOURCES, "vrain", unavailable)
    sources = ["vrain", "vgtb"]
    collect.run(sources=sources)
    collect.run(sources=sources)
    smtp.login.assert_called_with(USER, PASSWORD)
    assert smtp.send_message.call_count == 2
    for source, call in zip(sources, smtp.send_message.call_args_list):
        message = call.args[0]
        assert message["From"] == USER
        assert message["To"] == RECIPIENT
        assert SOURCE_LABELS[source] in message["Subject"]
        assert "cảnh báo" in message["Subject"].lower()

    last_error = queries.summary(db_conn)["vrain"]["last_run"]
    during_retry = []

    def recover(conn, run_id):
        during_retry.append(queries.summary(conn)["vrain"])
        return 0

    monkeypatch.setitem(collect.SOURCES, "vrain", recover)
    assert collect.run(sources=["vrain"])[0][1:3] == ("ok", 0)
    assert during_retry[0]["last_run"]["status"] == "running"
    assert during_retry[0]["active_error"] == last_error
    state = queries.summary(db_conn)
    assert state["vrain"]["active_error"] is None
    assert state["vgtb"]["active_error"]["status"] == "error"
    collect.run(sources=["vrain"])
    assert smtp.send_message.call_count == 3
    recovery = smtp.send_message.call_args.args[0]["Subject"]
    assert SOURCE_LABELS["vrain"] in recovery
    assert "phục hồi" in recovery.lower()

    monkeypatch.setitem(collect.SOURCES, "vrain", unavailable)
    collect.run(sources=["vrain"])
    assert smtp.send_message.call_count == 4
    assert "cảnh báo" in smtp.send_message.call_args.args[0]["Subject"].lower()


def test_missing_email_config_keeps_the_local_alert(db_conn, smtp, monkeypatch):
    monkeypatch.delenv("QUANTRAC_ALERT_TO")
    collect.run(sources=["vrain"])
    smtp.send_message.assert_not_called()
    assert queries.summary(db_conn)["vrain"]["active_error"]["status"] == "error"


def test_email_contains_only_the_safe_http_error(db_conn, smtp, monkeypatch):
    def faulty_server(conn, run_id):
        raise RuntimeError("Server error '503 Service Unavailable' for url 'https://example.invalid/?key=private'")

    monkeypatch.setitem(collect.SOURCES, "vrain", faulty_server)
    collect.run(sources=["vrain"])
    body = smtp.send_message.call_args.args[0].get_content()
    assert "HTTP 503" in body
    assert "private" not in body and "example.invalid" not in body


def test_second_collector_during_delivery_does_not_duplicate_or_hide_recovery(db_conn, smtp, monkeypatch):
    calls_during_delivery = []

    def on_send(message):
        smtp.send_message.side_effect = None
        collect.run(sources=["vrain"])
        monkeypatch.setitem(collect.SOURCES, "vrain", unchanged)
        collect.run(sources=["vrain"])
        calls_during_delivery.append(smtp.send_message.call_count)
        return {}

    smtp.send_message.side_effect = on_send
    collect.run(sources=["vrain"])
    assert calls_during_delivery == [1]
    assert smtp.send_message.call_count == 2
    assert "phục hồi" in smtp.send_message.call_args.args[0]["Subject"].lower()


def test_test_email_does_not_modify_collection_history(db_conn, smtp, monkeypatch):
    alerts.send_test_email()
    smtp.send_message.assert_called_once()
    mail = smtp.send_message.call_args.args[0]
    assert mail["To"] == RECIPIENT
    assert "thư thử" in mail["Subject"].lower()
    assert db_conn.execute("SELECT COUNT(*) FROM runs").fetchone()[0] == 0
    assert db_conn.execute("SELECT COUNT(*) FROM collector_state").fetchone()[0] == 0
    monkeypatch.delenv("QUANTRAC_ALERT_TO")
    with pytest.raises(ValueError, match="QUANTRAC_ALERT_TO"):
        alerts.send_test_email()
    smtp.send_message.assert_called_once()


def test_notification_failures_are_retried_without_exposing_secrets(db_conn, smtp, monkeypatch, capsys, caplog):
    smtp.send_message.side_effect = smtplib.SMTPException(PASSWORD)
    result = collect.run(sources=["vrain"])
    assert result[0][1:3] == ("error", 0)
    assert "source offline" in result[0][3]
    smtp.send_message.side_effect = None
    collect.run(sources=["vrain"])
    assert smtp.send_message.call_count == 2
    smtp.send_message.side_effect = smtplib.SMTPException(PASSWORD)
    monkeypatch.setitem(collect.SOURCES, "vrain", unchanged)
    assert collect.run(sources=["vrain"])[0][1:3] == ("ok", 0)
    assert smtp.send_message.call_count == 3
    output = capsys.readouterr()
    assert PASSWORD not in output.out + output.err + caplog.text + str(queries.summary(db_conn))
