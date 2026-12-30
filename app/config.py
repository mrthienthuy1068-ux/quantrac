"""Cấu hình chung cho app quan trắc."""
import os
import re
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("QUANTRAC_DATA", BASE_DIR / "data"))
DB_PATH = DATA_DIR / "quantrac.db"
EXCEL_DIR = DATA_DIR / "excel"
EXPORT_DIR = DATA_DIR / "exports"

TZ = "Asia/Ho_Chi_Minh"
HTTP_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

# --- Nguồn 1: vrain.vn (mạng trạm đo mưa, dữ liệu JSON công khai) ---
VRAIN_ALL_URL = "https://data.vrain.vn/public/current/all.json"
VRAIN_SUMMARY_URL = "https://data.vrain.vn/public/current/summary.json"
VRAIN_CITY_URL = "https://data.vrain.vn/public/current/{city_id}.json"
VRAIN_REFERER = "https://www.vrain.vn/"

# Lọc trạm vrain theo tên (để rỗng = lấy tất cả ~2581 trạm).
# Ví dụ: "Đắk Lắk,Đắk Nông" -> chỉ lấy trạm thuộc 2 tỉnh này (lọc theo tỉnh/địa chỉ).
VRAIN_PROVINCE_FILTER = [x.strip() for x in os.environ.get("VRAIN_PROVINCE_FILTER", "").split(",") if x.strip()]

# --- Nguồn 2: buonkuop.vn (thông số quan trắc hồ chứa thủy điện Srêpôk) ---
DEFAULT_BUONKUOP_URL = "https://buonkuop.vn:2016/pclb/quantrac.aspx"
DEFAULT_BUONKUOP_BACKUP_PROXY_FILE = BASE_DIR / "app" / "buonkuop-proxies-backup.json"
DEFAULT_BUONKUOP_PROXY_FILE = BASE_DIR / "app" / "buonkuop-proxies.json"


def _default_proxy_files():
    return ",".join(
        str(p) for p in (DEFAULT_BUONKUOP_BACKUP_PROXY_FILE, DEFAULT_BUONKUOP_PROXY_FILE) if p.exists()
    )


def _parse_proxy_env(raw):
    return [x.strip() for x in re.split(r"[,\n]+", raw or "") if x.strip()]


def _resolve_proxy_file_env(raw):
    val = (raw or "").strip()
    if not val or re.fullmatch(r"off|none|false|0", val, flags=re.I):
        return ""
    resolved = []
    for part in re.split(r"[,\n]+", val):
        item = part.strip()
        if not item:
            continue
        p = Path(item)
        resolved.append(str(p if p.is_absolute() else (BASE_DIR / p).resolve()))
    return ",".join(resolved)


def _parse_bool_env(raw, default):
    if raw is None or not str(raw).strip():
        return default
    val = str(raw).strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    return default


BUONKUOP_URL = os.environ.get("BUONKUOP_URL", "").strip() or DEFAULT_BUONKUOP_URL
BUONKUOP_PROXY = _parse_proxy_env(os.environ.get("BUONKUOP_PROXY", ""))
if "BUONKUOP_PROXY_FILE" in os.environ:
    BUONKUOP_PROXY_FILE = _resolve_proxy_file_env(os.environ.get("BUONKUOP_PROXY_FILE", ""))
else:
    BUONKUOP_PROXY_FILE = _default_proxy_files()
BUONKUOP_PROXY_AUTO_REFRESH = _parse_bool_env(os.environ.get("BUONKUOP_PROXY_AUTO_REFRESH"), True)

_INIT_BUONKUOP_URL = BUONKUOP_URL
_INIT_BUONKUOP_PROXY = list(BUONKUOP_PROXY)
_INIT_BUONKUOP_PROXY_FILE = BUONKUOP_PROXY_FILE
_INIT_BUONKUOP_PROXY_AUTO_REFRESH = BUONKUOP_PROXY_AUTO_REFRESH


def get_buonkuop_url():
    if BUONKUOP_URL != _INIT_BUONKUOP_URL:
        return BUONKUOP_URL
    return os.environ.get("BUONKUOP_URL", "").strip() or DEFAULT_BUONKUOP_URL


def get_buonkuop_proxies():
    if BUONKUOP_PROXY != _INIT_BUONKUOP_PROXY:
        return list(BUONKUOP_PROXY)
    return _parse_proxy_env(os.environ.get("BUONKUOP_PROXY", ""))


def get_buonkuop_proxy_file():
    if BUONKUOP_PROXY_FILE != _INIT_BUONKUOP_PROXY_FILE:
        return BUONKUOP_PROXY_FILE
    if "BUONKUOP_PROXY_FILE" in os.environ:
        return _resolve_proxy_file_env(os.environ.get("BUONKUOP_PROXY_FILE", ""))
    return _default_proxy_files()


def get_buonkuop_proxy_auto_refresh():
    if BUONKUOP_PROXY_AUTO_REFRESH != _INIT_BUONKUOP_PROXY_AUTO_REFRESH:
        return bool(BUONKUOP_PROXY_AUTO_REFRESH)
    return _parse_bool_env(os.environ.get("BUONKUOP_PROXY_AUTO_REFRESH"), True)

VGTB_CONFIG = os.environ.get("VGTB_CONFIG", "api")

# Web UI
WEB_HOST = os.environ.get("QUANTRAC_HOST", "0.0.0.0")
WEB_PORT = int(os.environ.get("QUANTRAC_PORT", "8088"))
WEB_USER = os.environ.get("QUANTRAC_USER", "")
WEB_PASS = os.environ.get("QUANTRAC_PASS", "")

# Giữ dữ liệu bao nhiêu ngày (0 = giữ mãi)
RETENTION_DAYS = int(os.environ.get("QUANTRAC_RETENTION_DAYS", "0"))

for d in (DATA_DIR, EXCEL_DIR, EXPORT_DIR):
    d.mkdir(parents=True, exist_ok=True)
