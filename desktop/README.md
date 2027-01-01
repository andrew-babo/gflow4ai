# Flow Studio cho Windows và macOS

Quản lý nhiều hồ sơ Google Flow trên Windows hoặc macOS: mỗi hồ sơ là **một Chrome thật riêng** (thư mục dữ liệu riêng) với **một proxy riêng**, xem màn hình mọi tài khoản cùng lúc, mở/chuyển/đóng tab. Mọi dữ liệu nằm trên máy người dùng — không máy chủ, không tài khoản Flow Studio.

## Dùng

1. Trên macOS, xem [Phát triển](#phát-triển). Trên Windows, giải nén `FlowStudio-<version>-win-x64.zip`, chạy `FlowStudio.exe` (cần Google Chrome đã cài).
2. **Thêm hồ sơ** (hoặc *Hàng loạt → Thêm nhiều hồ sơ từ danh sách proxy*), dán proxy dạng `host:port:user:pass`, `user:pass@host:port` hoặc `socks5://…`.
3. Bấm **Đăng nhập Google** → từ 0.1.4 mặc định mở **Chrome thường** (không gắn điều khiển của app, giống tự mở Chrome; vẫn đi qua proxy, giữ ngôn ngữ). Đăng nhập xong bấm **Xong, mở để làm việc**: app đóng êm Chrome thường (Chrome ghi cookie khi đóng), đọc phiên từ đĩa rồi mở lại Chrome có điều khiển trên Flow. Lần sau chỉ cần **Mở Chrome**. Đổi cách đăng nhập ở *Cài đặt → Chrome → Đăng nhập Google bằng*.
4. **Màn hình**: xem trực tiếp mọi Chrome đang mở; bấm một màn để xem lớn, danh sách tab, mở địa chỉ mới.
5. **Tạo hàng loạt** (từ 0.2.0): mỗi dòng một câu lệnh; chọn Ảnh / Video từ chữ / Video từ ảnh / Thành phần, model, tỉ lệ, số lượng; chọn hồ sơ chạy và cách chia (*Xoay vòng* hoặc *Mỗi hồ sơ chạy hết*). App ước tính credit trước, đọc lại giá Flow ngay trước khi bấm tạo và dừng nếu vượt trần mỗi việc / mỗi ngày (*Cài đặt → Tạo tự động*).
6. **Hàng đợi & thư viện**: theo dõi từng việc, xem ảnh/video đã tải, huỷ, thử lại, tạo thêm; mở thư mục kết quả (mặc định `Documents/Flow Studio`, đổi trong Cài đặt).
7. **Chrome cất trong app** (mặc định bật): Chrome có điều khiển được ẩn trên macOS hoặc mở ngoài mọi màn hình trên Windows, xem và **điều khiển ngay trong khung xem lớn** (bấm, kéo, cuộn, gõ — kể cả bộ gõ tiếng Việt và dán; nút tải tệp lên mở hộp chọn tệp của app). Khung chỉ để xem khi hồ sơ đang chạy việc tạo. **Lấy Chrome ra** chỉ cần cho menu chuột phải hay hộp thoại riêng của Chrome; **Cất vào app** để cất lại. *Xếp cửa sổ* cũng đưa các Chrome ra. Chrome thường để đăng nhập luôn hiện bình thường (Google cần cửa sổ thật, không gắn gì).
8. **Studio & lịch sử** (từ 0.3.0): ô soạn kiểu chat, dòng thời gian, Thư viện, Nhân vật & giọng. Lịch sử dài (> 400 việc) tải thêm từ máy khi cuộn lên / bấm "Tải thêm" (từ 0.4.1). **Nghe thử giọng** (0.4.1): giọng có sẵn tải mẫu công khai của Flow một lần qua proxy của hồ sơ (0 credit, không mở Chrome), sau đó phát từ máy; giọng tuỳ chỉnh nghe giọng gốc.
9. **Giờ & ngôn ngữ** (trong *Sửa hồ sơ*): mặc định theo IP proxy — Chrome có múi giờ và ngôn ngữ của nước proxy đi ra (IP Mỹ → giờ Mỹ, tiếng Anh Mỹ). Có thể chọn cố định hoặc giữ theo máy/Chrome. Đổi khi Chrome đang mở sẽ áp dụng ở lần mở sau.
10. **Chờ nhẹ** (0.5.0, *Cài đặt → Tạo tự động → Trong lúc Flow làm video*): **Giữ Flow mở** (mặc định, như trước) · **Chrome nghỉ nhẹ** (Chrome chỉ giữ một trang nhỏ và tự hỏi Flow) · **Tắt Chrome** (Flow nhận việc rồi app tắt hẳn Chrome của hồ sơ, hỏi trạng thái qua HTTP/2 đúng proxy của hồ sơ và tải kết quả). Đo trên VPS: app + Chrome lúc chờ 913 → 64 MiB. Áp dụng (0.5.3, sau ~30 việc thật trên 3 tài khoản): video từ câu lệnh Omni, Veo Lite và Veo Fast 1–4 bản, Veo Quality 1 bản; khung đầu/cuối (Omni 1–2 bản, Veo Lite/Fast 1 bản); thành phần Omni/Veo Lite/Veo Fast; sửa video Flow đã làm; kéo dài video (Chrome mở lại chỉ để ghép và tải cả cảnh); việc khác vẫn giữ Flow mở. Câu trong Cài đặt đọc thẳng từ danh sách này. Việc nhiều bản mà Flow chỉ làm được một phần thì app lưu bản đã có và ghi “k/N bản”. Flow hỏi quyền dùng ảnh thì app không tự đồng ý: hồ sơ tạm dừng, anh mở Chrome tự bấm rồi “Cho chạy tiếp”. Có gì lạ (bị từ chối, mất mạng, anh mở Chrome ra xem) thì việc quay về trang Flow của hồ sơ đó để đọc/tải tiếp — **không bao giờ bấm tạo lần hai**. Màn hình hiện nhóm “Chrome đang nghỉ”.

Dữ liệu nằm trong `%APPDATA%\Flow Studio` trên Windows hoặc `~/Library/Application Support/Flow Studio` trên macOS. App dùng DPAPI trên Windows và Keychain trên macOS để mã hoá mật khẩu proxy. Nếu không mã hoá được, app từ chối lưu mật khẩu.

## Kiến trúc

```text
renderer (src/studio, dùng chung với bản xem trước web)
   │  StudioApi → preload bridge (kênh cố định)
main process ── IPC kiểm nguồn app://bundle + zod
   ├─ StudioService   hồ sơ, trạng thái Chrome, khung hình, cài đặt, cất/lấy cửa sổ
   ├─ JobQueue        mỗi hồ sơ một việc; hồ sơ rảnh lấy việc kế (ưu tiên nhiều credit, lâu chưa dùng),
   │                  lỗi → nghỉ 2 phút, 3 lỗi/15 phút · hết credit · đăng xuất → tạm dừng hồ sơ
   ├─ FlowDriver      tạo bằng giao diện Flow (chuột/phím thật), đọc trạng thái từ phản hồi của chính trang,
   │                  tải ảnh/video từ URL ký của Flow qua forwarder của hồ sơ (HTTP/1.1 rồi HTTP/2, kiểm loại tệp, SHA-256)
   ├─ LightWatch      chờ nhẹ: sau khi Flow nhận việc, đọc trạng thái (chỉ RPC đọc) qua HTTP/2 + forwarder giữ lại
   │                  khi Chrome nghỉ/tắt; nghi ngờ gì thì trả việc về trang Flow, không tạo lại
   ├─ Store           node:sqlite, mật khẩu chỉ ở dạng mã hoá
   ├─ Forwarder       127.0.0.1:<port> → proxy thật (http/https/socks5), fail-closed
   ├─ ChromeSession   chrome.exe --user-data-dir=<riêng> --remote-debugging-pipe
   │                  tab, ảnh chụp (isolated world, không Runtime.enable), tên cookie → phiên
   └─ PlainChrome     chrome.exe --user-data-dir=<riêng> (không pipe/cổng debug) — chỉ để đăng nhập tay;
                      app giữ PID để biết khi đóng và đóng êm; phiên đọc từ tệp cookie khi Chrome đã tắt
```

- Proxy: trước khi mở Chrome, app kiểm qua chính forwarder của hồ sơ; proxy lỗi thì **không mở Chrome** (không lộ IP thật). Proxy chết giữa chừng thì mọi request lỗi, không có đường đi thẳng.
- Không mở cổng debug TCP; không cờ automation; WebRTC chỉ đi qua proxy và không lộ IP mạng nội bộ.
- Khớp mạng nhẹ, vẫn là Chrome thật (không vá Chromium, không giả vân tay): múi giờ đặt qua CDP cho mọi trang/iframe/worker trước khi script chạy; ngôn ngữ web qua `Preferences`, ngôn ngữ Chrome qua `Local State` + `--lang`. Từ 0.1.3, bỏ `--host-resolver-rules` theo yêu cầu để Chrome không hiện thanh cảnh báo; tên miền của yêu cầu qua forwarder vẫn do proxy tra (SOCKS dùng `socks5h`), nhưng **không còn khoá DNS toàn cục của Chrome, không bảo đảm chặn DNS nền/tra trước**. IP ra khác nước hoặc không xác định được múi giờ thì **không mở Chrome**.
- Kích thước cửa sổ chỉ đặt ở lần mở đầu; sau đó Chrome tự nhớ vị trí/kích thước của từng hồ sơ. Khi cất, cửa sổ nằm bên trái mọi màn hình (`--window-position` lúc mở, chỉnh lại qua CDP nếu Chrome kéo về); Chrome đã có `CalculateNativeWinOcclusion` tắt và `--disable-backgrounding-occluded-windows` nên trang vẫn vẽ (đo trên VPS: 60+ khung/giây, ảnh xem trực tiếp, tạo được). Tắt cất mà vị trí đã lưu nằm ngoài màn hình thì app đưa cửa sổ về giữa màn hình.
- Không tạo lại việc Flow đã nhận: sau lỗi/khởi động lại, app chỉ đọc trạng thái và tải lại, tránh trừ credit hai lần. Một mã media có thể có cả ảnh bìa (`/image/<id>`) và video (`/video/<id>`); app lưu URL theo loại và chỉ coi video xong khi có URL video.
- Phiên Google đọc thận trọng từ tên cookie (`SID`/`__Secure-1PSID`) — hiển thị "có vẻ đã đăng nhập", không khẳng định Flow dùng được. Khi Chrome tắt, app đọc **tên + tên miền** cookie từ tệp `Cookies` của hồ sơ (chỉ đọc, không đọc giá trị); Windows khoá tệp khi Chrome chạy nên lúc đó giữ trạng thái cũ.
- **Chrome thường (đăng nhập tay)** — học cách Youtube Content Clearer làm: không pipe/cổng debug, không CDP, không cờ ảnh trực tiếp; vẫn `--proxy-server` qua forwarder (kiểm proxy trước, fail-closed), WebRTC qua proxy, ngôn ngữ, `--window-name` theo tên hồ sơ. Giới hạn: không có hình xem trực tiếp/danh sách tab/Xếp cửa sổ, và **giờ là giờ của máy** (chỉ kết nối điều khiển mới đổi được múi giờ) — app hiện rõ giờ máy và báo khi lệch giờ theo IP. Đây không phải tính năng chống phát hiện; không có kiểm thử nào chứng minh Google chấp nhận tốt hơn. Đóng êm: Windows `taskkill /PID` (không `/F`, như bấm X), nơi khác SIGINT (đo được SIGTERM hay thoát trước khi ghi cookie).

## Phát triển

```bash
cd desktop
bun install          # ELECTRON_SKIP_BINARY_DOWNLOAD=1 nếu chỉ chạy test
bun run test         # vitest: args, CDP pipe, forwarder fail-closed, store, service, IPC, prefs, hàng đợi, tải tệp, giao thức Flow, bản đóng gói
                     # FS_CHROME=<chrome> thêm test Chromium thật (giờ/ngôn ngữ/worker/DNS, Chrome thường lưu cookie khi đóng)
bun run typecheck
bun run package:win  # out/ → release/FlowStudio-win32-x64 + ZIP (icon/metadata gắn sẵn)
bun run mac:dev      # mở Electron trên macOS
bun run mac:build    # tạo .app và .dmg riêng cho Intel và Apple Silicon trong release/
```

Trên Mac, cài Bun, Node.js 22 trở lên và Chrome. Chạy `bun install` ở thư mục gốc trước khi chạy các lệnh trong `desktop`. Có thể chọn Chrome Canary, Chromium hoặc ứng dụng riêng trong Cài đặt. Bản dựng ký ad-hoc để dùng tại máy, chưa được Apple công chứng và không tự cập nhật. Đóng cửa sổ vẫn giữ app chạy. Nhấn ⌘Q để thoát.

Để thử REST, MCP và Chrome bằng hồ sơ tạm, không đăng nhập Google hoặc mở đường hầm công khai, chạy trong `desktop`.

```bash
bun run mac:dev --self-test-local="$(mktemp -d)"
```

Kiểm thử đầu-cuối trên Windows thật, không đụng dữ liệu người dùng:

```powershell
FlowStudio.exe --self-test=C:\fs\report
```

Chạy trong thư mục dữ liệu tạm, dựng proxy thượng nguồn có mật khẩu ở 127.0.0.1, mở Chrome thật, kiểm tab/ảnh/phiên/fail-closed/giờ & ngôn ngữ/DNS/WebRTC/đóng cửa sổ/xoá hồ sơ, Chrome cất ngoài màn hình vẫn vẽ trang + lấy ra/cất lại, điều khiển từ khung xem (bấm, gõ tiếng Việt, Backspace, Ctrl+A, cuộn, tải tệp qua hộp chọn của app, cửa sổ vẫn cất), ảnh thư viện chỉ phục vụ qua `fsmedia://`, hàng đợi tạm dừng/huỷ (không gửi gì lên Flow), Chrome thường (không cờ debug, qua proxy, đưa cửa sổ lên, cookie google.com còn trên đĩa sau khi đóng, mở lại có điều khiển với giờ theo IP), ghi `report.json` + ảnh chụp. Mã thoát 0 = mọi bước đạt. Thêm `--self-test-proxy=<tệp>` (mỗi dòng một proxy, tối đa 20) để kiểm proxy thật: IP trong trang = IP đã kiểm, giờ/ngôn ngữ khớp; tệp bị xoá ngay sau khi đọc, mật khẩu không ghi vào báo cáo.

Self-test còn kiểm: Studio trống (3 gợi ý, bấm gợi ý chỉ điền ô soạn), mở Studio với 1.000 lượt trong DB tạm ≤ 500 ms (median 5 lần) và cuộn lên tải thêm 30 lượt, khung hình vẽ từ `fsmedia://`, video để sửa (độ dài đọc từ đầu tệp, ô tick quyền), lưu/đồng bộ nhân vật. Cửa sổ self-test chạy với cờ không dừng vẽ khi bị che, mọi lệnh vào cửa sổ có hạn giờ nên bước lỗi chứ không treo.

`tools/` chỉ dành cho phát triển nội bộ (máy thử VPS), không đóng gói vào app. `tools/ui-check/p4_ac.py` chạy các AC giao diện P4 bằng Playwright trên bản xem trước web (dữ liệu mẫu).

## Giấy phép bên thứ ba

Electron (MIT), React (MIT), lucide-react (ISC), proxy-chain (Apache-2.0), zod (MIT), phông Google Sans Flex (SIL OFL 1.1 — `src/renderer/fonts/OFL.txt`); bộ xoá logo `@pilio/gemini-watermark-remover` 1.0.48 (MIT, kèm mô hình FDnCNN của AllenK — MIT, ONNX Runtime Web — MIT, mediabunny — MPL-2.0). Bản đóng gói kèm `THIRD_PARTY_NOTICES.txt`.

## API & agent (0.4.0)
Cài đặt → **API & agent**: bật máy chủ (mặc định tắt, chỉ `http://127.0.0.1:47831`), tạo khoá `fsk_…` (hiện đúng một lần), dán cấu hình MCP vào Claude Desktop hoặc n8n. REST mô tả tại `/v1/openapi.json`, MCP tại `/mcp` (14 công cụ), hướng dẫn agent tải ở cùng tab. Mỗi khoá chỉ thấy việc và tệp của chính nó, có trần credit/ngày và 60 lượt/phút.

## Truy cập từ xa (0.5.12, docs/build-2.3)
Cài đặt → **API & agent** → **Truy cập từ xa**: Tắt (mặc định) · **Đường tạm Cloudflare** (`*.trycloudflare.com`, không cần tài khoản, đổi mỗi lần bật) · **Tên miền riêng** (Cloudflare Tunnel: dán token, Public Hostname trỏ `HTTP 127.0.0.1:47832`). App tự tải `cloudflared` 2026.10.7 chính thức vào `%APPDATA%\Flow Studio\bin`, kiểm SHA-256 trước mỗi lần chạy, chạy ẩn như tiến trình con (không cài service), token chỉ trong vault + biến môi trường của tiến trình con. Chỉ báo "Đang chạy" khi địa chỉ công khai trả đúng mã phiên của app.
- Khoá phải bật **Dùng từ xa**; khoá khác bị 403 `remote_not_allowed` khi gọi từ xa (trên máy vẫn dùng được).
- Agent cloud (Claude.ai, ChatGPT…) kết nối bằng OAuth: dán địa chỉ `…/mcp`, trang "GFlow4AI · Kết nối agent" hỏi khoá có Dùng từ xa → cấp quyền đúng bằng khoá đó. "Ứng dụng đã kết nối" liệt kê và ngắt từng app.
- Gọi từ xa không nhận `file_path`; kết quả có `downloadUrl` ký 1 giờ. Nhật ký đánh dấu "từ xa" + IP đã che.
- Kiểm: `tests/remote.test.ts`, `tests/tunnel.test.ts`; Internet thật `GFLOW_REAL_TUNNEL=1 npx vitest run tests/tunnel.real.test.ts`; Windows: bước "remote access" của `--self-test`.
