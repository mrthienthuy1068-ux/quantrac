"""Xuất Excel lưu trữ theo ngày: python -m app.export_daily [YYYY-MM-DD]
Mặc định xuất dữ liệu của ngày hôm qua, lưu vào data/excel/quantrac_<ngày>.xlsx
"""
import sys
from datetime import timedelta

from .config import EXCEL_DIR
from .excel import build_workbook
from .util import now_local


def main():
    if len(sys.argv) > 1:
        day = sys.argv[1]
    else:
        day = (now_local().date() - timedelta(days=1)).isoformat()
    out = EXCEL_DIR / f"quantrac_{day}.xlsx"
    path, counts = build_workbook(None, day, day, None, out)
    print(f"{day}: {path} {counts}")


if __name__ == "__main__":
    main()
