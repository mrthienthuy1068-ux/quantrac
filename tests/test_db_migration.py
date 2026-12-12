import sqlite3

import pytest

from app import db


def test_unsupported_schema_is_not_deleted(tmp_path, monkeypatch):
    path = tmp_path / 'legacy.db'
    monkeypatch.setattr(db, 'DB_PATH', path)
    with sqlite3.connect(path) as conn:
        conn.execute('CREATE TABLE readings(id INTEGER PRIMARY KEY, value REAL)')
        conn.execute('CREATE TABLE stations(id INTEGER PRIMARY KEY, station TEXT)')
        conn.execute('INSERT INTO readings(value) VALUES(42)')
    with pytest.raises(RuntimeError, match='schema'):
        db.init_db()
    with sqlite3.connect(path) as conn:
        assert conn.execute('SELECT value FROM readings').fetchone()[0] == 42


def test_reinitializing_preserves_observations(db_conn):
    db.upsert_readings(db_conn, [dict(source='vrain', station='A', ts='2026-12-07 08:00',
        metric='rain_mm', value=5, value_text='rain')])
    db.init_db()
    assert db_conn.execute('SELECT value FROM readings').fetchone()[0] == 5
