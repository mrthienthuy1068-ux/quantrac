# Quan trắc thủy văn — Vrain & Buôn Kuốp

Ứng dụng thu thập số liệu Vrain (`data.vrain.vn`) và Buôn Kuốp (`buonkuop.vn:2016`), lưu SQLite, xem qua web và xuất Excel. Kho mã này hỗ trợ **hai tùy chọn chạy độc lập** dùng chung một giao diện tĩnh ([`app/static/`](app/static/)) và cùng cấu trúc cơ sở dữ liệu `data/quantrac.db`:

- **Tùy chọn A — Python (`app/`):** phù hợp server Linux / VPS truyền thống với `systemd`.
- **Tùy chọn B — Node.js (`index.js`, `node/`):** phù hợp nền tảng chạy ứng dụng Node.js như **[BotKeep Cloud](https://botkeep.cloud/app)** (tích hợp sẵn bộ lập lịch cron trong tiến trình, không cần `systemd`).

Bạn chỉ cần cài **một trong hai** môi trường tùy hạ tầng đang dùng. App tự tạo `data/quantrac.db` khi khởi động lần đầu; Vrain cần một lần lấy mốc trước khi tính được lượng mưa theo giờ.

---

## Tùy chọn A: Cài đặt và chạy bằng Python (Linux / systemd)

### 1. Giải nén và cài gói Python

Cần Python 3.11 trở lên, `venv`, chứng chỉ CA và dữ liệu múi giờ (`tzdata`). Trên Debian/Ubuntu có thể cài các gói `python3`, `python3-venv`, `ca-certificates`, `tzdata` nếu còn thiếu. Server cần truy cập được `data.vrain.vn` (443) và `buonkuop.vn` (2016).

```bash
git clone <url-repo> ~/quantrac
cd ~/quantrac
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

### 2. Chạy thử Python

```bash
cd ~/quantrac
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m uvicorn app.web:app --host 127.0.0.1 --port 8088
```

Trong phiên SSH khác, kiểm tra `curl -fsS http://127.0.0.1:8088/health`. Để xem từ máy cá nhân, mở SSH tunnel rồi vào `http://127.0.0.1:8088/`:

```bash
ssh -N -L 8088:127.0.0.1:8088 <user>@<server>
```

Thu thập hoặc xuất Excel thủ công bằng Python:

```bash
cd ~/quantrac
.venv/bin/python -m app.collect
.venv/bin/python -m app.collect --source vrain   # chỉ chạy một nguồn
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m app.export_daily  # xuất ngày hôm qua vào data/excel/
```

Web chỉ hiển thị mẫu KTTV đúng phút `:00`; các mẫu gốc 15 phút vẫn được lưu và xuất Excel.

### 3. Tự chạy Python với systemd (tùy chọn)

Dừng web chạy thử bằng `Ctrl+C` trước để giải phóng cổng 8088. Nếu chưa từng chạy web hay thu thập, có thể khởi tạo DB bằng `.venv/bin/python -c 'from app.db import init_db; init_db()'` trong `~/quantrac`.

Các unit giả định app ở `~/quantrac`. Nếu chọn chỗ khác, sửa `WorkingDirectory` và `ExecStart` (và đường dẫn `EnvironmentFile` trong unit web) trước khi chép. Không dùng lệnh `install` để ghi đè các unit đang chạy nếu server đích đã có một bản Quan trắc.

Để bật xác thực HTTP Basic, tự tạo `~/quantrac/web.env` (quyền `0600`) và đặt cả hai biến `QUANTRAC_USER` và `QUANTRAC_PASS` với giá trị mới. Không đăng nhập Basic Auth qua HTTP công khai; dùng SSH tunnel hoặc reverse proxy HTTPS. Mẫu web chỉ lắng nghe trên loopback.

```bash
cd ~/quantrac
install -d ~/.config/systemd/user
install -m 644 systemd/*.service systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now quantrac-web.service quantrac-collect.timer quantrac-daily-export.timer
systemctl --user is-active quantrac-web.service
systemctl --user list-timers 'quantrac-*'
```

Lịch theo giờ Việt Nam: thu thập phút `05` mỗi giờ, xuất Excel lúc `00:15`. Để chạy sau khi reboot mà không cần đăng nhập, quản trị viên có thể bật `loginctl enable-linger "$USER"` cho tài khoản chạy app.

---

## Tùy chọn B: Cài đặt và chạy bằng Node.js (BotKeep Cloud / cục bộ)

Bản Node.js giữ nguyên toàn bộ chức năng, API, quy tắc tính mưa và xuất Excel streaming từ bản Python, dùng `node:sqlite` tích hợp sẵn trên Node 22.5+/24 (tự fallback sang `better-sqlite3` nếu chạy trên Node 20), và tích hợp sẵn lịch cron `node-cron` theo giờ Việt Nam (`Asia/Ho_Chi_Minh`).

### 1. Triển khai lên BotKeep Cloud (`https://botkeep.cloud/app`)

1. Kết nối kho mã này với **BotKeep Cloud**, chọn runtime **Node.js** (khuyến nghị **Node.js 22** hoặc **24 LTS**; hỗ trợ từ **Node.js 20+**).
2. Cấu hình khởi chạy:
   - **Startup / Main file:** `index.js`
   - **Start command:**
     ```bash
     npm install && npm start
     ```
     *(Nếu panel tự chạy `npm install` ở bước build, chỉ cần đặt lệnh chạy `npm start` hoặc `node index.js`.)*
3. Ứng dụng tự đọc cổng `SERVER_PORT || PORT || QUANTRAC_PORT || 8088` và lắng nghe trên `0.0.0.0`.
4. **Biến môi trường tùy chọn:**

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `SERVER_PORT` / `PORT` | `8088` | Cổng HTTP (do BotKeep Cloud tự cấp) |
| `QUANTRAC_USER` | *(trống)* | Tên đăng nhập HTTP Basic Auth (nên đặt cùng `QUANTRAC_PASS` khi mở công khai) |
| `QUANTRAC_PASS` | *(trống)* | Mật khẩu HTTP Basic Auth |
| `VRAIN_PROVINCE_FILTER` | *(trống)* | Lọc tỉnh Vrain, phân cách bằng dấu phẩy (ví dụ `Đắk Lắk,Đắk Nông`) |
| `QUANTRAC_DATA` | `./data` | Thư mục lưu `quantrac.db`, `excel/` và `exports/` |
| `QUANTRAC_SCHEDULER` | `true` | Bật/tắt lịch cron tự động trong tiến trình (`true`/`false`) |
| `QUANTRAC_COLLECT_ON_START` | `if-empty` | Tự thu thập khi khởi động: `if-empty` (khi DB trống), `true`, hoặc `false` |
| `QUANTRAC_COLLECT_CRON` | `5 * * * *` | Lịch cron thu thập theo giờ Việt Nam (`Asia/Ho_Chi_Minh`) |
| `QUANTRAC_DAILY_EXPORT` | `true` | Bật/tắt tự xuất Excel ngày hôm qua vào `data/excel/` |
| `QUANTRAC_EXPORT_CRON` | `15 0 * * *` | Lịch cron xuất Excel hàng ngày (`00:15` giờ Việt Nam) |
| `QUANTRAC_RETENTION_DAYS` | `0` | Số ngày giữ dữ liệu (`0` = giữ mãi) |

### 2. Chạy Node.js cục bộ và CLI

```bash
cd ~/quantrac
npm install
npm start
```

Mở trình duyệt tại `http://127.0.0.1:8088/`. Các lệnh CLI thủ công:

```bash
npm run collect
node node/collect.js --source vrain --prune
npm run export:daily
node node/export-daily.js 2026-12-06
```

---

## Sử dụng giao diện

- **Dữ liệu quan trắc:** lọc nguồn, tỉnh/thành, tên trạm và chỉ tiêu; chọn nhanh hôm nay, hôm qua, 7 hoặc 30 ngày. Ngày mặc định được tính theo giờ Việt Nam, không phụ thuộc múi giờ máy chủ.
- Bấm **Áp dụng** sau khi đổi bộ lọc. Bảng, biểu đồ và Excel sử dụng cùng bộ lọc đã áp dụng. Tên trạm là tìm kiếm chứa chuỗi; ký tự `%` và `_` được hiểu đúng là ký tự trong tên.
- Mỗi trang chứa 25 nhóm trạm/chỉ tiêu, với đầy đủ số đo trong khoảng ngày đã chọn. Bảng hiển thị 24 mốc thời gian mỗi lượt; dùng nút khoảng trước/tiếp để xem các mốc còn lại. API giới hạn mỗi lần xem/xuất qua web tối đa 31 ngày, không âm thầm cắt bớt dữ liệu.
- Bấm tên trạm trong bảng để mở biểu đồ của chỉ tiêu tương ứng và bảng số liệu chi tiết. Giá trị thiếu được giữ trống, không chuyển thành số 0 và không nối đường biểu đồ qua khoảng thiếu.
- **Nhật ký thu thập:** lọc nguồn và kết quả, xem thời điểm bắt đầu/kết thúc, số dòng thay đổi và thông báo. Đây là nhật ký tác vụ thu thập; nút **Làm mới** chỉ tải lại dữ liệu đã lưu.
- **Tự cập nhật** làm mới dữ liệu đang xem và trạng thái mỗi 60 giây; có thể tắt. Tab bị ẩn sẽ ngừng gửi yêu cầu tự động.

Trạng thái của hai nguồn được tính riêng: có lỗi, đang chạy, chưa có số liệu, chậm cập nhật (số liệu mới nhất quá 120 phút hoặc lần chạy treo quá 15 phút), hoặc đã cập nhật. Tổng dòng và tổng trạm ở phần trạng thái là thống kê toàn bộ dữ liệu lưu trữ, không phải bộ lọc bảng. `/health` chỉ xác nhận tiến trình web đang trả lời; theo dõi tình trạng nguồn tại `/api/summary`.

## Dữ liệu và Excel

Vrain lưu cả bộ đếm nguồn và lượng mưa tính từ chênh lệch các lần lấy mẫu. Lần đầu, khoảng bị bỏ lỡ hoặc bộ đếm đặt lại không được coi là không mưa. Chạy lại cùng giờ giữ mốc tính của khoảng đó; bước sang giờ mới dùng bộ đếm mới nhất của giờ trước. Nhãn giờ không thay thế cho thời điểm đo chính xác của nguồn.

Excel giữ đầy đủ số đo gốc, bao gồm mẫu KTTV 15 phút. Do đó số dòng xuất có thể lớn hơn số dòng được hiển thị trên web. File gồm các sheet theo nguồn, hàng là trạm/chỉ tiêu và cột là thời gian; sheet `ThongTin` ghi bộ lọc, đơn vị và cách đọc. Khi vượt giới hạn 16.384 cột, dữ liệu tiếp tục ở sheet có hậu tố `_2`, `_3`. File tải qua web được xóa khỏi thư mục xuất tạm sau khi gửi; file lưu trữ hàng ngày vẫn giữ trong `data/excel/`.

Schema hiện tại được nâng cấp bằng cách thêm bảng/chỉ mục, giữ nguyên số liệu. Với schema rất cũ không có `station_id`, ứng dụng dừng và báo cần chuyển đổi, không tự xóa dữ liệu. Khi chuyển từ bản cũ trong cùng giờ, mốc mưa được khôi phục từ bộ đếm thô của giờ trước nếu đủ căn cứ; thiếu mốc thì giữ trạng thái chưa đủ dữ liệu. Bản nâng cấp không tự sửa hồi tố mọi số đo đã sai trong lịch sử.

## Kiểm tra sau khi thay đổi

**Với Python:**

```bash
.venv/bin/python -m pytest -q -p no:cacheprovider
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/browser_smoke.py
```

**Với Node.js:**

```bash
npm test
for f in index.js node/*.js node/collectors/*.js app/static/app.js tests/node/*.js; do node --check "$f" || exit 1; done
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/node/browser_smoke.py
```

Các kiểm thử tự tạo cơ sở dữ liệu tạm và không gọi các nguồn thu thập thật. Giao diện dùng font và tài nguyên cục bộ trong [`app/static/`](app/static/), không cần kết nối CDN.
