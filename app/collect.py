"""Thu thập theo nguồn hoặc chạy mọi nguồn đã cấu hình."""
import argparse
import sys
import traceback
from datetime import datetime, timezone

from . import config
from .alerts import notify_source
from .collectors import buonkuop, vgtb, vrain
from .db import connect, init_db, log_run, prune

SOURCES = {
    "vrain": vrain.collect,
    "buonkuop": buonkuop.collect,
    "vgtb": vgtb.collect,
}


def run(sources=None, do_prune=False):
    init_db()
    conn = connect()
    results = []
    try:
        for name in sources or [s for s in SOURCES if s != "vgtb" or config.VGTB_CONFIG]:
            started = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
            run_id = log_run(conn, name, "running", 0, "", started, None)
            try:
                rows = SOURCES[name](conn, run_id=run_id)
                status, msg = "ok", f"{rows} dòng thay đổi"
            except Exception as exc:  # noqa: BLE001
                rows = 0
                status, msg = "error", f"{type(exc).__name__}: {exc}"
                traceback.print_exc(file=sys.stderr)
            finished = datetime.now(timezone.utc).replace(microsecond=0).isoformat()
            conn.execute(
                "UPDATE runs SET finished_at=?, status=?, rows=?, message=? WHERE id=?",
                (finished, status, rows, msg, run_id),
            )
            conn.commit()
            results.append((name, status, rows, msg))
            print(f"[{finished}] {name}: {status} - {msg}")
            notify_source(conn, name)
        if do_prune and config.RETENTION_DAYS > 0:
            n = prune(conn, config.RETENTION_DAYS)
            print(f"prune: xoá {n} dòng cũ hơn {config.RETENTION_DAYS} ngày")
    finally:
        conn.close()
    return results


def main():
    ap = argparse.ArgumentParser(description="Thu thập số liệu quan trắc theo giờ")
    ap.add_argument("--source", action="append", choices=list(SOURCES), help="chỉ chạy nguồn này (có thể lặp)")
    ap.add_argument("--prune", action="store_true", help="xoá dữ liệu cũ theo QUANTRAC_RETENTION_DAYS")
    args = ap.parse_args()
    res = run(args.source, args.prune)
    sys.exit(0 if all(r[1] == "ok" for r in res) else 1)


if __name__ == "__main__":
    main()
