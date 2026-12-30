# Quan trắc thủy văn và hồ chứa

**Tiếng Việt** · [English](README.en.md)

Theo dõi lượng mưa, mực nước và vận hành hồ từ Vrain, Buôn Kuốp và Vu Gia – Thu Bồn (VGTB). Bạn có thể tra cứu số liệu trên web, xuất Excel và nhận cảnh báo khi nguồn gặp lỗi.

Chỉ cần cài **một** trong hai bản. Cả hai dùng chung [giao diện web](app/static/), cung cấp cùng API và tự tạo cơ sở dữ liệu SQLite tại `data/quantrac.db` khi khởi động lần đầu. Vrain cần một lần lấy mốc trước khi tính được lượng mưa theo giờ.

| Môi trường | Hướng dẫn cài đặt | Lịch thu thập |
| --- | --- | --- |
| Máy chủ Linux hoặc VPS | [A · Python trên Linux](#python-trên-linux) | Bộ hẹn giờ `systemd` |
| BotKeep Cloud hoặc máy chạy Node.js | [B · Node.js và BotKeep Cloud](#nodejs-và-botkeep-cloud) | Tích hợp trong ứng dụng |

[Cảnh báo](#cảnh-báo-lỗi-nguồn-qua-giao-diện-và-email) · [API VGTB](#api-vgtb) · [Giao diện](#sử-dụng-giao-diện) · [Excel](#dữ-liệu-và-excel) · [Kiểm thử](#kiểm-tra-sau-khi-thay-đổi)

Máy chạy ứng dụng cần kết nối được tới `data.vrain.vn` (443), `buonkuop.vn` (2016) và `vgtb.thientaivietnam.com` (443). Khi triển khai từ kho riêng tư, hãy dùng tài khoản GitHub có quyền đọc kho.

## Python trên Linux

### 1. Tải mã nguồn và cài các gói Python

Cần Python 3.11 trở lên, `venv`, chứng chỉ CA và dữ liệu múi giờ. Trên Debian/Ubuntu, các gói tương ứng là `python3`, `python3-venv`, `ca-certificates` và `tzdata`. Nếu đã tải kho về `~/quantrac`, hãy bỏ qua dòng `git clone`.

```bash
git clone https://github.com/mrthienthuy1068-ux/quantrac.git ~/quantrac
cd ~/quantrac
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

### 2. Chạy thử Python

```bash
cd ~/quantrac
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m uvicorn app.web:app --host 127.0.0.1 --port 8088
```

Trong cửa sổ dòng lệnh khác trên máy chủ, kiểm tra bằng `curl -fsS http://127.0.0.1:8088/health`. Nếu chạy trên VPS, mở đường hầm SSH từ máy cá nhân. Thay `user@server` bằng tên tài khoản và địa chỉ VPS.

```bash
ssh -N -L 8088:127.0.0.1:8088 user@server
```

Mở [giao diện quan trắc](http://127.0.0.1:8088/). Uvicorn chỉ chạy máy chủ web. Để có dữ liệu, chạy một lượt thu thập trên máy chủ hoặc bật lịch ở bước 3.

```bash
cd ~/quantrac
.venv/bin/python -m app.collect
.venv/bin/python -m app.collect --source vrain   # chỉ chạy một nguồn
TZ=Asia/Ho_Chi_Minh .venv/bin/python -m app.export_daily  # xuất ngày hôm qua vào data/excel/
```

### 3. Tự chạy Python với systemd (tùy chọn)

Dừng web chạy thử bằng `Ctrl+C` trước để giải phóng cổng 8088. Nếu chưa từng chạy web hay thu thập, có thể khởi tạo DB bằng `.venv/bin/python -c 'from app.db import init_db; init_db()'` trong `~/quantrac`.

Các [tệp cấu hình systemd](systemd/) dùng đường dẫn `~/quantrac`. Nếu cài ở chỗ khác, sửa `WorkingDirectory` và `ExecStart` trong từng dịch vụ, đồng thời sửa `EnvironmentFile` trong dịch vụ web và thu thập. Dịch vụ xuất Excel hằng ngày không đọc `web.env`. Nếu đổi `QUANTRAC_DATA`, hãy đặt cùng đường dẫn trong dịch vụ xuất Excel. Kiểm tra các tệp dịch vụ hiện có trước khi chạy lệnh `install` để tránh ghi đè cấu hình riêng.

Để bật xác thực HTTP Basic, tạo `~/quantrac/web.env` (quyền `0600`) và đặt cả `QUANTRAC_USER` và `QUANTRAC_PASS`. Dịch vụ web mặc định chỉ lắng nghe trên `127.0.0.1`. Khi truy cập từ xa, dùng đường hầm SSH hoặc proxy ngược có HTTPS để bảo vệ thông tin đăng nhập.

```bash
cd ~/quantrac
install -d ~/.config/systemd/user
install -m 644 systemd/*.service systemd/*.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now quantrac-web.service quantrac-collect.timer quantrac-daily-export.timer
systemctl --user is-active quantrac-web.service
systemctl --user list-timers 'quantrac-*'
```

Theo giờ Việt Nam, ứng dụng thu thập vào phút `05` mỗi giờ và xuất Excel lúc `00:15`. Để dịch vụ tự chạy sau khi khởi động lại máy mà không cần đăng nhập, quản trị viên có thể bật `loginctl enable-linger "$USER"` cho tài khoản chạy ứng dụng.

---

## Node.js và BotKeep Cloud

Bản Node.js hỗ trợ từ phiên bản 20. Nên dùng **Node.js 22.13 trở lên hoặc 24 LTS** để có sẵn `node:sqlite`. Nếu môi trường thiếu mô-đun này, ứng dụng dùng `better-sqlite3`. Bộ lập lịch `node-cron` chạy theo giờ Việt Nam (`Asia/Ho_Chi_Minh`).

### 1. Triển khai lên BotKeep Cloud

1. Trên [BotKeep Cloud](https://botkeep.cloud/app), kết nối kho `mrthienthuy1068-ux/quantrac`, chọn nhánh `main` và môi trường **Node.js**.
2. Đặt **Startup / Main file** thành `index.js`. Nếu BotKeep cài các gói khi dựng ứng dụng, đặt **Start command** thành `npm start`. Nếu chưa có bước cài gói, dùng `npm install && npm start`.
3. Trong **Environment**, đặt cả `QUANTRAC_USER` và `QUANTRAC_PASS` khi mở ứng dụng ra Internet. Dùng HTTPS và lưu mật khẩu, token dưới dạng **Secret**. Chọn nơi lưu trữ lâu dài cho `QUANTRAC_DATA` để giữ số liệu và trạng thái cảnh báo khi triển khai lại.
4. Bấm **Save** rồi **Restart**. Mở **Nhật ký thu thập** để kiểm tra lượt chạy đầu tiên. Khi cơ sở dữ liệu chưa có số đo, lịch mặc định chạy ngay lúc khởi động. Nếu đã có số đo, lượt kế tiếp chạy vào phút `05` mỗi giờ.

### 2. Biến môi trường của Node.js

Ứng dụng lắng nghe trên `0.0.0.0` theo mặc định. Các biến cổng được xét từ trái sang phải. Xem [cách bật email](#bật-email-trên-botkeep-bằng-gmail) để cấu hình SMTP.

| Biến | Mặc định | Ý nghĩa |
| --- | --- | --- |
| `SERVER_PORT` / `PORT` / `QUANTRAC_PORT` | `8088` | Cổng HTTP do nền tảng cấp hoặc do bạn đặt |
| `QUANTRAC_HOST` | `0.0.0.0` | Địa chỉ lắng nghe. Dùng `127.0.0.1` để giới hạn truy cập trên máy cục bộ |
| `QUANTRAC_USER` | *(trống)* | Tên đăng nhập HTTP Basic Auth (nên đặt cùng `QUANTRAC_PASS` khi mở công khai) |
| `QUANTRAC_PASS` | *(trống)* | Mật khẩu HTTP Basic Auth |
| `BUONKUOP_URL` | `https://buonkuop.vn:2016/pclb/quantrac.aspx` | Địa chỉ trang nguồn Buôn Kuốp |
| `BUONKUOP_PROXY` | *(trống)* | Một hoặc nhiều proxy ưu tiên cho Buôn Kuốp (phân cách bằng dấu phẩy hoặc xuống dòng; hỗ trợ `http://`, `https://`, `socks5://`, `socks5h://`, `socks4://`, `socks4a://`) |
| `BUONKUOP_PROXY_FILE` | `app/buonkuop-proxies-backup.json,app/buonkuop-proxies.json` | Một hoặc nhiều tệp danh sách proxy dự phòng (JSON hoặc văn bản, phân cách bằng dấu phẩy hoặc xuống dòng). Đặt `off`, `none`, `false`, `0` hoặc chuỗi rỗng để tắt |
| `BUONKUOP_PROXY_AUTO_REFRESH` | `true` | Tự tìm thêm danh sách proxy Việt Nam trực tuyến (ProxyScrape / GeoNode) khi toàn bộ proxy trong tệp đều thất bại |
| `VGTB_CONFIG` | `api` | Đọc trực tiếp từ VGTB. Đặt chuỗi rỗng để tắt hoặc nhập đường dẫn tệp JSON |
| `VGTB_USERNAME` / `VGTB_PASSWORD` | *(trống)* | Tài khoản dự phòng khi API dữ liệu yêu cầu đăng nhập (HTTP 401) |
| `VGTB_TOKEN` | *(trống)* | Bearer token tùy chọn, được gửi từ yêu cầu đầu tiên nếu đã đặt |
| `VRAIN_PROVINCE_FILTER` | *(trống)* | Lọc tỉnh Vrain, phân cách bằng dấu phẩy (ví dụ `Đắk Lắk,Đắk Nông`) |
| `QUANTRAC_DATA` | `./data` | Thư mục lưu `quantrac.db`, `excel/` và `exports/` |
| `QUANTRAC_SCHEDULER` | `true` | Đặt `false` để tắt lịch tự động và lượt thu thập lúc khởi động |
| `QUANTRAC_COLLECT_ON_START` | `if-empty` | Chọn `if-empty` (chưa có số đo hoặc tự thử lại nguồn đang thiếu/lỗi sau khi khởi động lại), `true` (luôn chạy) hoặc `false` (không chạy) |
| `QUANTRAC_COLLECT_CRON` | `5 * * * *` | Lịch cron thu thập theo giờ Việt Nam (`Asia/Ho_Chi_Minh`) |
| `QUANTRAC_DAILY_EXPORT` | `true` | Bật/tắt tự xuất Excel ngày hôm qua vào `data/excel/` |
| `QUANTRAC_EXPORT_CRON` | `15 0 * * *` | Lịch cron xuất Excel hàng ngày (`00:15` giờ Việt Nam) |
| `QUANTRAC_RETENTION_DAYS` | `0` | Số ngày giữ dữ liệu (`0` = giữ mãi) |

### 3. Chạy Node.js trên máy cá nhân

*(Lưu ý về Buôn Kuốp:)* Khi triển khai ngoài Việt Nam (ví dụ BotKeep Cloud), máy chủ `buonkuop.vn:2016` có thể chặn IP quốc tế. Dự án kèm sẵn hai tệp [app/buonkuop-proxies-backup.json](app/buonkuop-proxies-backup.json) và [app/buonkuop-proxies.json](app/buonkuop-proxies.json) để tự động chuyển sang proxy Việt Nam khi kết nối trực tiếp thất bại (dùng chung cho cả Node.js và Python). Nếu toàn bộ proxy trong tệp đều thất bại và `BUONKUOP_PROXY_AUTO_REFRESH=true`, ứng dụng sẽ tự lấy thêm proxy Việt Nam trực tuyến từ ProxyScrape / GeoNode làm phương án dự phòng cuối. Các proxy miễn phí có thể hết hạn hoặc thay đổi theo thời gian; để ổn định hơn, hãy thay tệp này hoặc đặt `BUONKUOP_PROXY` trỏ tới proxy Việt Nam của riêng bạn. Đặt `BUONKUOP_PROXY_FILE=off` để tắt danh sách proxy dự phòng. Thông tin đăng nhập trong URL proxy luôn được che trong log và không lưu vào cơ sở dữ liệu.

Nếu đã tải kho về `~/quantrac`, hãy bỏ qua dòng `git clone`.

```bash
git clone https://github.com/mrthienthuy1068-ux/quantrac.git ~/quantrac
cd ~/quantrac
npm install
npm start
```

Mở [giao diện quan trắc](http://127.0.0.1:8088/). Bạn cũng có thể chạy thủ công các lệnh thu thập và xuất Excel trong thư mục dự án.

```bash
npm run collect
node node/collect.js --source vrain --prune
npm run export:daily
node node/export-daily.js 2026-12-06
```

---

## Cảnh báo lỗi nguồn qua giao diện và email

Ứng dụng theo dõi riêng Vrain, Buôn Kuốp và Vu Gia – Thu Bồn. Sau mỗi lượt thu thập, ứng dụng báo lỗi nếu mất kết nối, API trả lỗi hoặc nguồn trực tuyến không có số đo hợp lệ nào. Giá trị 0 và số đo trùng với lần trước vẫn hợp lệ.

- **Giao diện** tự hiển thị cảnh báo đỏ kèm tên nguồn và giờ Việt Nam. Bấm **Xem nhật ký** để mở các lần lỗi của nguồn đó. Cảnh báo vẫn hiện trong lúc thử lại và biến mất khi thu thập thành công. Nếu đang mở trang, bạn sẽ thấy thông báo phục hồi màu xanh.
- **Email** hoạt động cả khi bạn đóng trình duyệt. Với mỗi nguồn, ứng dụng gửi một thư khi bắt đầu gặp lỗi và một thư khi lấy lại được số liệu. Nếu gửi thư thất bại, ứng dụng vẫn thu thập các nguồn khác và thử gửi lại ở lượt sau nếu thông báo còn phù hợp. Giữ thư mục dữ liệu SQLite trên ổ lưu trữ lâu dài để tránh báo lặp khi triển khai lại.

Lịch mặc định kiểm tra lúc phút 05 mỗi giờ. Khi bật **Tự cập nhật**, trang đang mở tải lại trạng thái mỗi 60 giây. Bấm **Làm mới** chỉ đọc kết quả đã lưu. Nếu ứng dụng hoặc lịch thu thập ngừng chạy, hệ thống không thể tự gửi cảnh báo.

### Bật email trên BotKeep bằng Gmail

1. Đăng nhập tài khoản Gmail dùng để gửi thư, bật **Xác minh 2 bước**, rồi mở [Mật khẩu ứng dụng của Google](https://myaccount.google.com/apppasswords). Tạo mật khẩu cho `QuanTrac` và sao chép 16 ký tự, bỏ dấu cách. Giữ kín mật khẩu này.
2. Trên [BotKeep](https://botkeep.cloud/app), mở **quantrac → GitHub**, cập nhật từ nhánh `main` và cho ứng dụng chạy `npm install` để cài thư viện gửi thư.
3. Vào **Environment**. Tạo từng biến dưới đây, thay các giá trị ví dụ bằng thông tin của bạn. Lưu mật khẩu ở dạng **Secret**. Bạn có thể dùng cùng một Gmail để gửi và nhận.

   | Tên biến | Giá trị ví dụ |
   | --- | --- |
   | `QUANTRAC_SMTP_HOST` | `smtp.gmail.com` |
   | `QUANTRAC_SMTP_PORT` | `465` |
   | `QUANTRAC_SMTP_USER` | `sender@example.com` |
   | `QUANTRAC_SMTP_PASSWORD` | Mật khẩu ứng dụng vừa tạo ở bước 1 |
   | `QUANTRAC_ALERT_TO` | `recipient@example.com` |

4. Bấm **Save** rồi **Restart**. Nếu có terminal chạy lệnh trong môi trường ứng dụng, chạy `npm run alert:test` một lần để gửi thư **[Quan trắc] Thư thử**. Kiểm tra cả hộp thư rác. Lệnh này không gọi nguồn dữ liệu và không tạo sự cố giả.

Ứng dụng cần kết nối ra máy chủ SMTP. Cổng `465` dùng TLS ngay khi kết nối. Nếu nhà cung cấp hỗ trợ STARTTLS, bạn có thể dùng cổng `587`. Đặt thêm `QUANTRAC_ALERT_FROM` nếu địa chỉ gửi được phép khác với tên đăng nhập SMTP. Để tắt email, bỏ `QUANTRAC_ALERT_TO`. Cảnh báo trên giao diện vẫn hoạt động.

Với **Python và systemd**, thêm các biến trên vào `~/quantrac/web.env` (quyền `0600`), mỗi dòng có dạng `TÊN_BIẾN=giá_trị`. Dịch vụ thu thập đọc lại tệp vào lượt kế tiếp. Để gửi thư thử trong môi trường đã nạp các biến này, chạy `.venv/bin/python -m app.alerts --test`.

## API VGTB

Python và Node.js mặc định gọi trực tiếp API của Vu Gia – Thu Bồn (VGTB) để lấy số liệu KTTV, hồ chứa và hồ thủy lợi. Bạn có thể để trống thông tin đăng nhập khi API cho phép đọc công khai. Sau lượt chạy, mở **Nhật ký thu thập**, chọn **Nguồn → Vu Gia – Thu Bồn** và xem cột **Kết quả**.

Nếu giao diện VGTB hoặc dịch vụ đăng nhập gặp lỗi, ứng dụng vẫn lấy được các số liệu mà API cho phép đọc trực tiếp. Giao diện và API dùng chung tên miền. Khi cả tên miền hoặc API dữ liệu bị gián đoạn, ứng dụng ghi lỗi vào nhật ký và thử lại theo lịch. Số liệu đã lưu trong SQLite vẫn có thể tra cứu và xuất Excel.

Để chạy ngay một lượt, dùng `.venv/bin/python -m app.collect --source vgtb` hoặc `npm run collect -- --source vgtb`. Địa chỉ gốc cho các truy vấn bên dưới là `https://vgtb.thientaivietnam.com/api/v1/`. Xem [tài liệu API VGTB](https://vgtb.thientaivietnam.com/openapi.json).

| Dữ liệu | Đường dẫn GET | Nội dung |
| --- | --- | --- |
| Danh mục trạm KTTV | `kttv/stations?limit=500&offset=0` | Đọc lần lượt các trang theo mã `station_id` để lưu tên, địa phương, sông và ngưỡng báo động, kể cả khi trạm chưa có số đo |
| Thủy văn KTTV | `kttv/matrix?from_date=YYYY-MM-DD&to_date=YYYY-MM-DD&frequency=1h` | Một dòng mỗi trạm, mực nước (m) theo giờ Việt Nam, mã trạm, sông, tỉnh và ba ngưỡng báo động |
| Hồ thủy điện | `reservoirs` và `reservoirs/observations/matrix` | Danh mục hồ, thời điểm đo gần nhất, mực nước, dung tích, lưu lượng đến và các thành phần xả |
| Hồ thủy lợi | `irrigation-reservoirs` và `irrigation-reservoirs/observations/matrix` | Danh mục hồ, huyện, mực nước, dung tích, % dung tích thiết kế và lưu lượng đến/xả |
| Chuỗi theo ngày của từng hồ | `reservoirs/{id}/observations?date=YYYY-MM-DD` hoặc `irrigation-reservoirs/{id}/observations?date=YYYY-MM-DD` | `id` là ID trong danh mục, phản hồi có mảng `items` |

Ứng dụng lấy ma trận KTTV của ngày hiện tại và mẫu mới nhất của các hồ. Với hồ có số liệu hôm nay, lần đầu hoặc khi thiếu hơn một giờ, ứng dụng đọc thêm chuỗi của ngày đó. Hồ chỉ có mẫu cũ vẫn giữ nguyên thời điểm gốc. Bảng giữ giá trị thiếu và loại các cột dự báo 12 giờ, các ô KTTV có dấu sao và các mốc tương lai.

Trong **Bộ lọc dữ liệu**, bấm **Mực nước KTTV · Vu Gia – Thu Bồn** để mở danh sách trạm và xem bảng mực nước. Nút này giữ khoảng ngày đã chọn và đặt lại các bộ lọc khác. Trong **Tìm trong danh mục**, nhập tên, mã trạm, sông hoặc địa phương, có thể gõ không dấu. Ví dụ, `cam le` tìm Cẩm Lệ (71521), `71529` tìm Nông Sơn, còn `da nang` tìm các trạm thuộc TP. Đà Nẵng. Bấm tên trạm để xem biểu đồ trong kỳ.

Danh mục hiển thị mực nước gần nhất đã lưu kèm ngày giờ đo. Bảng bên dưới giữ tên trạm kể cả khi kỳ đã chọn chưa có mẫu. Chỉ số đo thực tế từ ma trận KTTV được đưa vào chuỗi và tệp Excel. Nếu danh mục tạm thời gián đoạn, ứng dụng tiếp tục dùng tên trạm từ ma trận và giữ các trạm đã lưu.

Để xem thêm các hồ, chọn **Tất cả** trong **Nhóm quan trắc**, chọn **Nguồn → Vu Gia – Thu Bồn**, xóa bộ lọc chỉ tiêu nếu cần rồi bấm **Áp dụng**. Mở **Danh mục trạm và hồ Vu Gia – Thu Bồn** để lọc theo khu vực và tra ngưỡng mực nước.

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
- Có thể chạy lại một tệp để cập nhật số đo đã hiệu chỉnh. Ứng dụng chỉ ghi dữ liệu sau khi đọc thành công toàn bộ nhóm đã cấu hình.

## Sử dụng giao diện

- Trong **Dữ liệu quan trắc**, chọn **Thủy văn (KTTV)**, **Hồ chứa**, **Hồ thủy lợi** hoặc **Tất cả**. Có thể lọc tiếp theo nguồn, tỉnh/thành, tên trạm/hồ, chỉ tiêu và ngày theo giờ Việt Nam.
- **Mới nhất trong kỳ** hiển thị thời điểm, giá trị và chênh lệch giữa hai mẫu liền nhau của từng trạm và chỉ tiêu trong khoảng đã chọn. **Theo thời gian** hiển thị bảng diễn biến. Ô chênh lệch để trống bằng dấu gạch khi thiếu một trong hai giá trị.
- Bấm **Áp dụng** sau khi đổi bộ lọc. Bảng, biểu đồ và **Tải Excel** dùng chung bộ lọc đã áp dụng. Ô **Trạm / hồ** tìm theo một phần tên. Với trạm KTTV của VGTB, ô này còn hỗ trợ tên không dấu, mã trạm và tỉnh/thành. Ký tự `%` và `_` được hiểu đúng là ký tự trong tên.
- Mỗi trang chứa 25 nhóm trạm/chỉ tiêu. Bảng **Theo thời gian** hiển thị 24 mốc mỗi lượt. Dùng **Khoảng trước** và **Khoảng tiếp** để xem các mốc còn lại. API giới hạn mỗi lần xem hoặc xuất qua web ở 31 ngày.
- Trong **Bảng số liệu**, bấm biểu tượng ở cột **Biểu đồ** để xem diễn biến của chỉ tiêu ngay dưới bảng. Bấm biểu tượng ở dòng khác để đổi biểu đồ. Bấm lại biểu tượng hoặc nút **×** để đóng. Bấm tên trạm vẫn mở cửa sổ chi tiết.
- Trong **Nhật ký thu thập**, lọc theo nguồn và kết quả để xem thời điểm bắt đầu, kết thúc, số dòng thay đổi và thông báo. Nút **Làm mới** chỉ tải lại dữ liệu đã lưu.
- **Tự cập nhật** làm mới dữ liệu đang xem và trạng thái mỗi 60 giây. Bạn có thể tắt tính năng này. Tab bị ẩn sẽ ngừng gửi yêu cầu tự động.

Trang hiển thị trạng thái riêng cho từng nguồn. VGTB hiển thị **Chưa cấu hình** khi đặt `VGTB_CONFIG` thành chuỗi rỗng và chưa có dữ liệu hay lịch sử thu thập. Nguồn được đánh dấu trễ khi số đo gần nhất đã quá 120 phút hoặc lượt thu thập đã chạy từ 15 phút trở lên. Tổng dòng và tổng trạm là thống kê toàn bộ dữ liệu lưu trữ. Xem trạng thái nguồn tại `/api/summary`.

### Xem biểu đồ

- **Cả kỳ** hiển thị toàn bộ khoảng ngày đã áp dụng, kể cả khi bảng đang ở chế độ **Mới nhất trong kỳ**. Các nút **6 giờ**, **12 giờ** và **24 giờ** tính lùi từ số đo cuối cùng có giá trị trong kỳ. Chúng chỉ thay đổi biểu đồ, thống kê và bảng chi tiết bên dưới. Khoảng ngày xuất Excel giữ nguyên.
- Rê chuột, chạm hoặc dùng phím mũi tên trên biểu đồ để xem giờ đo và giá trị. Bấm **Phóng to biểu đồ** để xem rộng hơn. Nhấn `Esc` để thu nhỏ, nhấn lần nữa để đóng. Mở **Xem số liệu dạng bảng** để đọc ghi chú của từng mẫu.
- Lượng mưa hiển thị bằng cột. **Tổng lượng mưa** chỉ cộng các số đo mưa trong giờ có giá trị. Nếu thiếu giờ đo, tổng này có thể thấp hơn lượng mưa thực tế. Bộ đếm mưa cộng dồn được hiển thị riêng.
- Các chỉ tiêu khác dùng biểu đồ đường. Đường ngắt tại mẫu thiếu. Số 0 vẫn được tính vào thống kê. Với mực nước KTTV của VGTB, bấm **Báo động 1** để ẩn hoặc hiện đường ngưỡng khi trạm có công bố giá trị này.

## Dữ liệu và Excel

Vrain lưu cả bộ đếm nguồn và lượng mưa tính từ chênh lệch các lần lấy mẫu. Khi lấy mẫu lần đầu, bỏ lỡ một giờ hoặc bộ đếm đặt lại, lượng mưa của khoảng đó được ghi là thiếu. Chạy lại cùng giờ giữ mốc tính của khoảng đó. Bước sang giờ mới, ứng dụng dùng bộ đếm mới nhất của giờ trước. Nhãn giờ chỉ biểu thị khoảng lấy mẫu.

Với các trạm TTV của Buôn Kuốp, bảng web chỉ hiện mẫu đúng phút `:00`. Excel giữ đầy đủ số đo gốc, bao gồm mẫu 15 phút. Do đó số mẫu xuất có thể nhiều hơn số mẫu hiển thị trên web.

Mỗi nguồn có một trang tính, hàng là trạm/chỉ tiêu và cột là thời gian. Trang `ThongTin` ghi bộ lọc, đơn vị và cách đọc. Khi vượt giới hạn 16.384 cột, dữ liệu tiếp tục ở trang có hậu tố `_2`, `_3`. Ứng dụng xóa tệp tạm sau khi gửi cho trình duyệt và giữ các bản xuất hằng ngày trong `data/excel/`.

Khi nâng cấp, ứng dụng thêm bảng và chỉ mục, giữ nguyên số liệu. Với cơ sở dữ liệu rất cũ thiếu `station_id`, ứng dụng dừng và báo cần chuyển đổi. Nếu nâng cấp trong cùng giờ, ứng dụng khôi phục mốc mưa từ bộ đếm thô của giờ trước khi đủ căn cứ. Nếu thiếu mốc, lượng mưa vẫn ở trạng thái chưa đủ dữ liệu. Bản nâng cấp không tự sửa các số đo sai trong quá khứ.

## Kiểm tra sau khi thay đổi

Chạy từ thư mục dự án. Các kiểm thử dùng cơ sở dữ liệu tạm và dữ liệu mẫu. Hai lệnh kiểm thử giao diện cần `uv` và Chromium. Nếu trình duyệt nằm ngoài đường dẫn mặc định, đặt `CHROMIUM_PATH` trỏ tới tệp thực thi.

### Kiểm thử Python

```bash
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pytest -q -p no:cacheprovider
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/browser_smoke.py
```

### Kiểm thử Node.js

```bash
npm test
for f in index.js node/*.js node/collectors/*.js app/static/*.js tests/node/*.js; do node --check "$f" || exit 1; done
TMPDIR=/tmp uv run --no-project --with-requirements requirements-dev.txt --with playwright python -B tests/node/browser_smoke.py
```

Giao diện dùng phông chữ và tài nguyên cục bộ trong [`app/static/`](app/static/), không cần kết nối CDN.
