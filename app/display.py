"""Helpers to shape saved observations for the web view (without changing storage)."""
import unicodedata


def _sort_key(text):
    text = str(text or "").replace("Đ", "D").replace("đ", "d")
    return "".join(c for c in unicodedata.normalize("NFD", text).casefold() if unicodedata.category(c) != "Mn")


def sort_rows_by_province(rows):
    """Group Vrain rows by city/province, then by station; other sources last."""
    return sorted(
        rows,
        key=lambda r: (
            0 if r.get("source") == "vrain" else 1,
            _sort_key(r.get("city")),
            _sort_key(r.get("station")),
            _sort_key(r.get("metric")),
            r.get("ts", ""),
        ),
    )


def hourly_display_rows(rows):
    """Collapse KTTV 15-minute samples to one display value per hour.

    The last (latest) sample within each hour represents that hour in the UI.
    Non-KTTV source rows pass through unchanged; source/DB/Excel observations stay intact.
    """
    ordered = sorted(rows, key=lambda r: (r["ts"], r["station"], r["metric"]))
    result = []
    ktvv = {}
    for row in ordered:
        is_kttv = row.get("source") == "buonkuop" and row.get("station", "").lower().startswith("ttv ")
        if not is_kttv:
            result.append(row)
            continue
        # Only show true on-the-hour observations; discard :15/:30/:45 from UI.
        if row["ts"][14:16] != "00":
            continue
        hour = row["ts"][:13] + ":00"
        key = (row["source"], row["station"], row["metric"], hour)
        ktvv[key] = {**row, "ts": hour}
    result.extend(ktvv.values())
    return sorted(result, key=lambda r: (r["ts"], r["source"], r["station"], r["metric"]))
