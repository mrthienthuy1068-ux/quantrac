import os
import tempfile

import pytest

# Configuration creates directories on import; keep even collection isolated.
_test_data = tempfile.TemporaryDirectory(prefix="quantrac-tests-")
os.environ["QUANTRAC_DATA"] = _test_data.name


@pytest.fixture
def db_conn(tmp_path, monkeypatch):
    from app import config, db

    path = tmp_path / "quantrac.db"
    monkeypatch.setattr(db, "DB_PATH", path)
    monkeypatch.setattr(config, "DB_PATH", path)
    db.init_db()
    conn = db.connect()
    yield conn
    conn.close()

