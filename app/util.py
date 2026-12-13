"""Tiện ích thời gian: mọi mốc 'ts' lưu trong DB là epoch giây (UTC)."""
from datetime import date, datetime
from zoneinfo import ZoneInfo
import re

from .config import TZ

TZINFO = ZoneInfo(TZ)
FMT = "%Y-%m-%d %H:%M"


def to_epoch(ts_str):
    """'YYYY-MM-DD HH:MM' (giờ VN) -> epoch giây."""
    return int(datetime.strptime(ts_str, FMT).replace(tzinfo=TZINFO).timestamp())


def fmt_ts(epoch):
    """epoch giây -> 'YYYY-MM-DD HH:MM' (giờ VN)."""
    return datetime.fromtimestamp(int(epoch), TZINFO).strftime(FMT)


def observation_ts(epoch):
    stamp = datetime.fromtimestamp(int(epoch), TZINFO)
    return stamp.strftime(FMT + ":%S" if stamp.second else FMT)


def day_bounds(start=None, end=None):
    """'YYYY-MM-DD' -> (epoch đầu ngày, epoch cuối ngày). None = không giới hạn."""
    lo = int(datetime.combine(date.fromisoformat(start), datetime.min.time(), TZINFO).timestamp()) if start else 0
    hi = (
        int(datetime.combine(date.fromisoformat(end), datetime.max.time().replace(microsecond=0), TZINFO).timestamp())
        if end
        else 2**40
    )
    return lo, hi


def now_local():
    return datetime.now(TZINFO)


def date_range(start=None, end=None, max_days=31):
    """Normalize inclusive dates independently of the operating system timezone."""
    today = now_local().date().isoformat()
    start = start or end or today
    end = end or today
    if not all(re.fullmatch(r"\d{4}-\d{2}-\d{2}", value) for value in (start, end)):
        raise ValueError("Ngày phải có dạng YYYY-MM-DD")
    try:
        first, last = date.fromisoformat(start), date.fromisoformat(end)
    except ValueError as exc:
        raise ValueError("Ngày không hợp lệ") from exc
    if first.year < 1970 or last.year < 1970:
        raise ValueError("Chỉ hỗ trợ dữ liệu từ ngày 1970-01-01")
    if first > last:
        raise ValueError("Ngày bắt đầu phải trước hoặc bằng ngày kết thúc")
    if max_days and (last - first).days + 1 > max_days:
        raise ValueError(f"Chọn tối đa {max_days} ngày cho mỗi lần xem")
    return start, end


def hour_str(dt=None):
    dt = dt or now_local()
    return dt.replace(minute=0, second=0, microsecond=0).strftime(FMT)
