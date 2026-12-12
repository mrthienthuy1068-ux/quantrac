# Quan trắc — cài trên server Linux mới

App thu thập số liệu Vrain và Buôn Kuốp, lưu SQLite, xem qua web và xuất Excel. Gói này chứa mã nguồn, kiểm thử và mẫu cấu hình systemd; không có cơ sở dữ liệu, file Excel cũ hay mật khẩu. App tự tạo `data/quantrac.db` khi khởi động web hoặc thu thập lần đầu. Lịch sử bắt đầu từ các lần thu thập mới; Vrain cần một lần lấy mốc trước khi tính được mưa theo giờ.

## 1. Giải nén và cài

Cần Python 3.11 trở lên, `venv`, chứng chỉ CA và dữ liệu múi giờ (`tzdata`). Trên Debian/Ubuntu có thể cài các gói `python3`, `python3-venv`, `ca-certificates`, `tzdata` nếu còn thiếu; kiểm tra `python3 --version` trước. Server cần truy cập được hai nguồn HTTPS `data.vrain.vn` (443) và `buonkuop.vn` (2016).

Giải nén vào thư mục home của tài khoản chạy app để dùng nguyên các mẫu systemd. Nếu `~/quantrac` đã tồn tại, sao lưu hoặc giải nén vào thư mục khác trước, không ghi đè trực tiếp.

```bash
tar -xzf ./quantrac-source.tar.gz -C "$HOME"  # thay tên file bằng tên gói đã tải
cd ~/quantrac
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

## 2. Chạy thử

```bash
cd ~/quantrac
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m uvicorn app.web:app --host 127.0.0.1 --port 8088
```

Trong phiên SSH khác, kiểm tra `curl -fsS http://127.0.0.1:8088/health`. Để xem từ máy cá nhân, mở SSH tunnel (`<user>` và `<server>` là tài khoản và địa chỉ server mới), rồi vào `http://127.0.0.1:8088/`:

```bash
ssh -N -L 8088:127.0.0.1:8088 <user>@<server>
```

Để thu thập hay xuất Excel thủ công:

```bash
cd ~/quantrac
.venv/bin/python -m app.collect
.venv/bin/python -m app.collect --source vrain   # chỉ chạy một nguồn
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m app.export_daily  # xuất ngày hôm qua vào data/excel/
```

Web chỉ hiển thị mẫu KTTV đúng phút `:00`; các mẫu gốc 15 phút vẫn được lưu và xuất Excel.

## 3. Tự chạy với systemd (tùy chọn)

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

Chạy kiểm thử sau khi cài: `.venv/bin/python -m pip install -r requirements-dev.txt` và `.venv/bin/python -m pytest -q`.

## 4. Sử dụng giao diện

- **Dữ liệu quan trắc:** lọc nguồn, tỉnh/thành, tên trạm và chỉ tiêu; chọn nhanh hôm nay, hôm qua, 7 hoặc 30 ngày. Ngày mặc định được tính theo giờ Việt Nam, không phụ thuộc múi giờ máy chủ.
- Bấm **Áp dụng** sau khi đổi bộ lọc. Bảng, biểu đồ và Excel sử dụng cùng bộ lọc đã áp dụng. Tên trạm là tìm kiếm chứa chuỗi; ký tự `%` và `_` được hiểu đúng là ký tự trong tên.
- Mỗi trang chứa 25 nhóm trạm/chỉ tiêu, với đầy đủ số đo trong khoảng ngày đã chọn. Bảng hiển thị 24 mốc thời gian mỗi lượt; dùng nút khoảng trước/tiếp để xem các mốc còn lại. API giới hạn mỗi lần xem/xuất qua web tối đa 31 ngày, không âm thầm cắt bớt dữ liệu.
- Bấm tên trạm trong bảng để mở biểu đồ của chỉ tiêu tương ứng và bảng số liệu chi tiết. Giá trị thiếu được giữ trống, không chuyển thành số 0 và không nối đường biểu đồ qua khoảng thiếu.
- **Nhật ký thu thập:** lọc nguồn và kết quả, xem thời điểm bắt đầu/kết thúc, số dòng thay đổi và thông báo. Đây là nhật ký tác vụ thu thập; nút **Làm mới** chỉ tải lại dữ liệu đã lưu.
- **Tự cập nhật** làm mới dữ liệu đang xem và trạng thái mỗi 60 giây; có thể tắt. Tab bị ẩn sẽ ngừng gửi yêu cầu tự động.

Trạng thái của hai nguồn được tính riêng: có lỗi, đang chạy, chưa có số liệu, chậm cập nhật (số liệu mới nhất quá 120 phút hoặc lần chạy treo quá 15 phút), hoặc đã cập nhật. Tổng dòng và tổng trạm ở phần trạng thái là thống kê toàn bộ dữ liệu lưu trữ, không phải bộ lọc bảng. `/health` chỉ xác nhận tiến trình web đang trả lời; theo dõi tình trạng nguồn tại `/api/summary`.

## 5. Dữ liệu và Excel

Vrain lưu cả bộ đếm nguồn và lượng mưa tính từ chênh lệch các lần lấy mẫu. Lần đầu, khoảng bị bỏ lỡ hoặc bộ đếm đặt lại không được coi là không mưa. Chạy lại cùng giờ giữ mốc tính của khoảng đó; bước sang giờ mới dùng bộ đếm mới nhất của giờ trước. Nhãn giờ không thay thế cho thời điểm đo chính xác của nguồn.

Excel giữ đầy đủ số đo gốc, bao gồm mẫu KTTV 15 phút. Do đó số dòng xuất có thể lớn hơn số dòng được hiển thị trên web. File gồm các sheet theo nguồn, hàng là trạm/chỉ tiêu và cột là thời gian; sheet `ThongTin` ghi bộ lọc, đơn vị và cách đọc. Khi vượt giới hạn 16.384 cột, dữ liệu tiếp tục ở sheet có hậu tố `_2`, `_3`. File tải qua web được xóa khỏi thư mục xuất tạm sau khi gửi; file lưu trữ hàng ngày vẫn giữ trong `data/excel/`.

Schema hiện tại được nâng cấp bằng cách thêm bảng/chỉ mục, giữ nguyên số liệu. Với schema rất cũ không có `station_id`, ứng dụng dừng và báo cần chuyển đổi, không tự xóa dữ liệu. Khi chuyển từ bản cũ trong cùng giờ, mốc mưa được khôi phục từ bộ đếm thô của giờ trước nếu đủ căn cứ; thiếu mốc thì giữ trạng thái chưa đủ dữ liệu. Bản nâng cấp không tự sửa hồi tố mọi số đo đã sai trong lịch sử.

## 6. Kiểm tra sau khi thay đổi

```bash
.venv/bin/python -m pytest -q -p no:cacheprovider
node --check app/static/app.js
```

Kiểm thử tự tạo cơ sở dữ liệu tạm và không gọi các nguồn thu thập thật. Có thêm kiểm tra Chromium cho lọc, phân trang, biểu đồ, tải Excel, nhật ký, lỗi kết nối và giao diện 1440/1024/768/390 px:

```bash
# Nếu đã có uv và Chromium; các gói kiểm thử chạy trong môi trường riêng.
uv run --no-project --with-requirements requirements-dev.txt --with playwright python tests/browser_smoke.py
```

Có thể đặt `CHROMIUM_PATH` nếu Chromium không nằm trong PATH. Script khởi động web trên cổng loopback tạm, dùng số liệu giả lập và tự dừng sau khi kiểm tra. Giao diện dùng font và tài nguyên cục bộ, không cần kết nối CDN.
