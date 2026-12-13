# Quan trắc thủy văn và hồ chứa

Ứng dụng thu thập số liệu Vrain, Buôn Kuốp và Vu Gia – Thu Bồn (VGTB), lưu SQLite, tra cứu qua web và xuất Excel. Hai tùy chọn chạy dùng chung [giao diện web](app/static/) và cơ sở dữ liệu `data/quantrac.db`.

- **Tùy chọn A — Python (`app/`):** phù hợp server Linux / VPS truyền thống với `systemd`.
- **Tùy chọn B — Node.js (`index.js`, `node/`):** phù hợp nền tảng chạy ứng dụng Node.js như **[BotKeep Cloud](https://botkeep.cloud/app)** (tích hợp sẵn bộ lập lịch cron trong tiến trình, không cần `systemd`).

Bạn chỉ cần cài **một trong hai** môi trường tùy hạ tầng đang dùng. App tự tạo `data/quantrac.db` khi khởi động lần đầu; Vrain cần một lần lấy mốc trước khi tính được lượng mưa theo giờ.

---

## Tùy chọn A: Cài đặt và chạy bằng Python (Linux / systemd)

### 1. Giải nén và cài gói Python

Cần Python 3.11 trở lên, `venv`, chứng chỉ CA và dữ liệu múi giờ (`tzdata`). Trên Debian/Ubuntu có thể cài các gói `python3`, `python3-venv`, `ca-certificates`, `tzdata` nếu còn thiếu. Server cần truy cập được `data.vrain.vn` (443), `buonkuop.vn` (2016) và `vgtb.thientaivietnam.com` (443).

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

Với các trạm TTV của Buôn Kuốp, bảng web hiển thị mẫu đúng phút `:00`. Excel giữ các mẫu gốc 15 phút.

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
| `VGTB_CONFIG` | `api` | Đọc trực tiếp từ VGTB. Đặt chuỗi rỗng để tắt hoặc nhập đường dẫn tệp JSON |
| `VGTB_USERNAME` / `VGTB_PASSWORD` | *(trống)* | Tài khoản dự phòng khi API dữ liệu yêu cầu đăng nhập (HTTP 401) |
| `VGTB_TOKEN` | *(trống)* | Bearer token tùy chọn, được gửi từ yêu cầu đầu tiên nếu đã đặt |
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

## Cảnh báo lỗi nguồn qua giao diện và email

Ứng dụng theo dõi riêng Vrain, Buôn Kuốp và Vu Gia – Thu Bồn. Khi một lượt thu thập thất bại, chẳng hạn do mất kết nối, API trả lỗi hoặc toàn bộ nguồn trực tuyến không có số đo hợp lệ, ứng dụng sẽ báo lỗi. Giá trị 0 và số đo trùng với lần trước vẫn hợp lệ.

- **Giao diện** tự hiển thị cảnh báo đỏ kèm tên nguồn và giờ Việt Nam. Bấm **Xem nhật ký** để mở các lần lỗi của nguồn đó. Cảnh báo vẫn hiện trong lúc thử lại và biến mất khi thu thập thành công. Nếu đang mở trang, bạn sẽ thấy thông báo phục hồi màu xanh.
- **Email** hoạt động cả khi bạn đóng trình duyệt. Mỗi nguồn gửi một thư khi bắt đầu gặp lỗi và một thư khi lấy lại được số liệu. Nếu gửi thư thất bại, ứng dụng vẫn thu thập các nguồn khác và thử gửi lại ở lượt sau nếu thông báo còn phù hợp. Giữ thư mục dữ liệu SQLite trên ổ lưu trữ lâu dài để tránh báo lặp khi triển khai lại.

Lịch mặc định kiểm tra lúc phút 05 mỗi giờ. Khi bật **Tự cập nhật**, trang đang mở tải lại trạng thái mỗi 60 giây. Bấm **Làm mới** chỉ đọc kết quả đã lưu. Nếu ứng dụng hoặc lịch thu thập ngừng chạy, hệ thống không thể tự gửi cảnh báo.

### Bật email trên BotKeep bằng Gmail

1. Đăng nhập tài khoản Gmail dùng để gửi thư, bật **Xác minh 2 bước**, rồi mở [Mật khẩu ứng dụng của Google](https://myaccount.google.com/apppasswords). Tạo mật khẩu cho `QuanTrac` và sao chép 16 ký tự, bỏ dấu cách. Giữ kín mật khẩu này.
2. Trên [BotKeep](https://botkeep.cloud/app), mở **quantrac → GitHub**, cập nhật từ nhánh `main` và cho ứng dụng chạy `npm install` để cài thư viện gửi thư.
3. Vào **Environment**. Tạo từng biến dưới đây, thay các giá trị ví dụ bằng thông tin của bạn. Lưu mật khẩu ở dạng **Secret**. Bạn có thể dùng cùng một Gmail để gửi và nhận.

| Tên biến | Giá trị ví dụ |
| --- | --- |
| `QUANTRAC_SMTP_HOST` | `smtp.gmail.com` |
| `QUANTRAC_SMTP_PORT` | `465` |
| `QUANTRAC_SMTP_USER` | `diachi.gui@gmail.com` |
| `QUANTRAC_SMTP_PASSWORD` | Mật khẩu ứng dụng vừa tạo ở bước 1 |
| `QUANTRAC_ALERT_TO` | `diachi.nhan@gmail.com` |

4. Bấm **Save** rồi **Restart**. Nếu có terminal chạy lệnh trong môi trường ứng dụng, chạy `npm run alert:test` một lần để gửi thư **[Quan trắc] Thư thử**. Kiểm tra cả hộp thư rác. Lệnh này không gọi nguồn dữ liệu và không tạo sự cố giả.

Ứng dụng cần kết nối ra máy chủ SMTP. Cổng `465` dùng TLS ngay khi kết nối. Nếu nhà cung cấp hỗ trợ STARTTLS, bạn có thể dùng cổng `587`. Đặt thêm `QUANTRAC_ALERT_FROM` nếu địa chỉ gửi được phép khác với tên đăng nhập SMTP. Để tắt email, bỏ `QUANTRAC_ALERT_TO`. Cảnh báo trên giao diện vẫn hoạt động.

Với **Python và systemd**, thêm các biến trên vào `~/quantrac/web.env` (quyền `0600`), mỗi dòng có dạng `TÊN_BIẾN=giá_trị`. Dịch vụ thu thập đọc lại tệp vào lượt kế tiếp. Để gửi thư thử trong môi trường đã nạp các biến này, chạy `.venv/bin/python -m app.alerts --test`.

## Nguồn Vu Gia – Thu Bồn (VGTB)

Python và Node.js mặc định gọi trực tiếp API dữ liệu KTTV, hồ chứa và hồ thủy lợi. Các truy vấn bên dưới hiện cho phép đọc khi chưa đăng nhập. Trên BotKeep, cập nhật ứng dụng từ nhánh `main`, bấm **Restart**, rồi xem **Nhật ký thu thập → Vu Gia – Thu Bồn** sau lượt chạy tiếp theo. Lịch mặc định chạy ở phút 05 mỗi giờ.

Nếu giao diện VGTB hoặc dịch vụ đăng nhập gặp lỗi, ứng dụng vẫn lấy được các số liệu mà API cho phép đọc trực tiếp. Giao diện và API dùng chung tên miền. Khi cả tên miền hoặc API dữ liệu bị gián đoạn, ứng dụng ghi lỗi vào nhật ký và thử lại theo lịch. Số liệu đã lưu trong SQLite vẫn có thể tra cứu và xuất Excel.

Để chạy ngay một lượt, dùng `python -m app.collect --source vgtb` hoặc `npm run collect -- --source vgtb`. Địa chỉ gốc là `https://vgtb.thientaivietnam.com/api/v1/`. [Tài liệu API VGTB](https://vgtb.thientaivietnam.com/openapi.json)

| Dữ liệu | Đường dẫn GET | Nội dung |
| --- | --- | --- |
| Thủy văn KTTV | `kttv/matrix?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD&frequency=1h` | Một dòng mỗi trạm, mực nước (m) theo giờ Việt Nam, mã trạm, sông, tỉnh và ba ngưỡng báo động |
| Hồ thủy điện | `reservoirs` và `reservoirs/observations/matrix` | Danh mục hồ, thời điểm đo gần nhất, mực nước, dung tích, lưu lượng đến và các thành phần xả |
| Hồ thủy lợi | `irrigation-reservoirs` và `irrigation-reservoirs/observations/matrix` | Danh mục hồ, huyện, mực nước, dung tích, % dung tích thiết kế và lưu lượng đến/xả |
| Chuỗi theo ngày của từng hồ | `reservoirs/{id}/observations?date=YYYY-MM-DD` hoặc `irrigation-reservoirs/{id}/observations?date=YYYY-MM-DD` | `id` là ID trong danh mục, phản hồi có mảng `items` |

Ứng dụng lấy ma trận KTTV từng ngày và mẫu mới nhất của các hồ. Với hồ có số liệu ngày hiện tại, lần đầu hoặc khi thiếu hơn một giờ, ứng dụng đọc thêm chuỗi của ngày đó. Hồ chỉ có mẫu cũ vẫn giữ nguyên thời điểm gốc. Bảng số liệu dùng các trường thực đo và giữ giá trị thiếu. Các cột dự kiến 12 giờ, các ô KTTV có dấu sao và mốc tương lai được loại khỏi số đo. Mở **Danh mục trạm và hồ Vu Gia – Thu Bồn** để xem cả các hồ chưa có mẫu, lọc theo khu vực và tra ngưỡng mực nước nguồn công bố.

### Xác thực và nhập dữ liệu từ tệp

Trên BotKeep, đặt biến trong **Environment** của ứng dụng. Với systemd, đặt biến trong `~/quantrac/web.env`.

- Trong chế độ mặc định `VGTB_CONFIG=api`, nếu API trả về HTTP 401 khi đọc chưa xác thực và đã có `VGTB_USERNAME` cùng `VGTB_PASSWORD`, ứng dụng gọi API đăng nhập một lần rồi thử lại đúng truy vấn đó. Ứng dụng dùng mã truy cập vừa nhận cho phần còn lại của lượt thu thập.
- Nếu có `VGTB_TOKEN`, ứng dụng dùng mã này ngay từ đầu. Khi VGTB từ chối mã hoặc trả về HTTP 403, lượt thu thập dừng và ghi lỗi vào nhật ký.
- Để nhập ngoại tuyến, đặt `VGTB_CONFIG` thành đường dẫn đến bản chụp JSON dạng `vgtb-api-v1` hoặc tệp ánh xạ dùng trường `file`. Nhập từ tệp chỉ cần quyền đọc tệp.
- Đặt `VGTB_CONFIG` thành chuỗi rỗng để tắt lịch thu thập VGTB.

Ví dụ sau minh họa cách ánh xạ **một tệp xuất của người vận hành**. Thay tên cột và đường dẫn danh sách theo mẫu dữ liệu thực được cấp.

```json
{
  "kttv": {
    "file": "tram.json",
    "records": "data.stations",
    "fields": {"id": "ma", "name": "ten", "time": "thoi_diem_do", "city": "tinh"},
    "metrics": {"water_level_m": "muc_nuoc_met", "discharge_m3s": "luu_luong_m3_giay"}
  }
}
```

- Mỗi khóa `kttv`, `reservoir`, `irrigation` khai báo một nhóm. Đường dẫn `file` được tính từ thư mục chứa tệp cấu hình. Để đọc API, thay `file` bằng `url` chứa địa chỉ HTTPS chính thức. Ứng dụng gửi `VGTB_TOKEN` đến máy chủ VGTB. Với máy chủ khác, chỉ bật `"bearer": true` nếu token được cấp cho địa chỉ đó.
- `records` là đường dẫn đến danh sách. Bỏ trường này nếu JSON gốc đã là một mảng. Mỗi bản ghi cần mã, tên, thời điểm và ít nhất một cột chỉ tiêu đã ánh xạ. `city` là tùy chọn. Mã được lưu theo nhóm, nên hai trạm trùng tên hoặc hai nhóm dùng cùng một mã vẫn có chuỗi số liệu riêng.
- Thời điểm dùng ISO, ví dụ `2026-12-07T01:15:10Z` hoặc `2026-12-07 08:15:10`. Giờ thiếu múi giờ được hiểu theo giờ Việt Nam. Dữ liệu được lưu đến giây. Ánh xạ các cột theo đúng đơn vị trong [danh mục chỉ tiêu](app/monitoring.json). Giá trị `null` là một mẫu thiếu, số 0 là một phép đo.
- Chạy riêng một lượt bằng `npm run collect -- --source vgtb` hoặc `python -m app.collect --source vgtb`. Có thể chạy lại một tệp để cập nhật số đo đã hiệu chỉnh. Mỗi lượt chỉ ghi sau khi đọc thành công toàn bộ nhóm đã cấu hình.

## Sử dụng giao diện

- Trong **Dữ liệu quan trắc**, chọn **Thủy văn (KTTV)**, **Hồ chứa**, **Hồ thủy lợi** hoặc **Tất cả**. Có thể lọc tiếp theo nguồn, tỉnh/thành, tên trạm/hồ, chỉ tiêu và ngày theo giờ Việt Nam.
- **Mới nhất trong kỳ** hiển thị thời điểm, giá trị và chênh lệch giữa hai mẫu liền nhau của từng trạm và chỉ tiêu trong khoảng đã chọn. **Theo thời gian** hiển thị bảng diễn biến. Ô chênh lệch để trống bằng dấu gạch khi thiếu một trong hai giá trị.
- Bấm **Áp dụng** sau khi đổi bộ lọc. Bảng, biểu đồ và Excel sử dụng cùng bộ lọc đã áp dụng. Tên trạm là tìm kiếm chứa chuỗi; ký tự `%` và `_` được hiểu đúng là ký tự trong tên.
- Mỗi trang chứa 25 nhóm trạm/chỉ tiêu, với đầy đủ số đo trong khoảng ngày đã chọn. Bảng hiển thị 24 mốc thời gian mỗi lượt; dùng nút khoảng trước/tiếp để xem các mốc còn lại. API giới hạn mỗi lần xem/xuất qua web tối đa 31 ngày, không âm thầm cắt bớt dữ liệu.
- Bấm tên trạm trong bảng để mở biểu đồ của chỉ tiêu tương ứng và bảng số liệu chi tiết. Giá trị thiếu được giữ trống, không chuyển thành số 0 và không nối đường biểu đồ qua khoảng thiếu.
- **Nhật ký thu thập:** lọc nguồn và kết quả, xem thời điểm bắt đầu/kết thúc, số dòng thay đổi và thông báo. Đây là nhật ký tác vụ thu thập; nút **Làm mới** chỉ tải lại dữ liệu đã lưu.
- **Tự cập nhật** làm mới dữ liệu đang xem và trạng thái mỗi 60 giây; có thể tắt. Tab bị ẩn sẽ ngừng gửi yêu cầu tự động.

Trang hiển thị trạng thái riêng cho từng nguồn. VGTB hiển thị **Chưa cấu hình** khi đặt `VGTB_CONFIG` thành chuỗi rỗng và chưa có dữ liệu hay lịch sử thu thập. Số đo gần nhất quá 120 phút hoặc lượt chạy treo quá 15 phút được đánh dấu trễ. Tổng dòng và tổng trạm là thống kê toàn bộ dữ liệu lưu trữ. Xem trạng thái nguồn tại `/api/summary`.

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
