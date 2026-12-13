"""Cấu hình chung cho app quan trắc."""
import os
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
BUONKUOP_URL = "https://buonkuop.vn:2016/pclb/quantrac.aspx"

VGTB_CONFIG = os.environ.get("VGTB_CONFIG")
if VGTB_CONFIG is None:
    has_vgtb_credentials = any(os.environ.get(key, "").strip() for key in ("VGTB_USERNAME", "VGTB_PASSWORD", "VGTB_TOKEN"))
    VGTB_CONFIG = "api" if has_vgtb_credentials else ""

# Web UI
WEB_HOST = os.environ.get("QUANTRAC_HOST", "0.0.0.0")
WEB_PORT = int(os.environ.get("QUANTRAC_PORT", "8088"))
WEB_USER = os.environ.get("QUANTRAC_USER", "")
WEB_PASS = os.environ.get("QUANTRAC_PASS", "")

# Giữ dữ liệu bao nhiêu ngày (0 = giữ mãi)
RETENTION_DAYS = int(os.environ.get("QUANTRAC_RETENTION_DAYS", "0"))

for d in (DATA_DIR, EXCEL_DIR, EXPORT_DIR):
    d.mkdir(parents=True, exist_ok=True)
