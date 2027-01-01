import type { Pattern } from "./types";

/**
 * Text produced by profile, proxy, network, identity, bulk-add and time-format rules (src/studio/domain) and by
 * shared UI helpers that throw errors. UI copy itself uses t(vi, en) and is not repeated here.
 */
export const EXACT: Record<string, string> = {
  "Ánh sao": "Starlight",
  // domain/profile.ts — validation
  "Đặt tên cho hồ sơ": "Give the profile a name",
  "Tên có ký tự không hợp lệ": "The name has characters that aren't allowed",
  "Đã có hồ sơ cùng tên": "A profile with this name already exists",
  "Chọn một hình đại diện": "Choose an avatar",
  // domain/profile.ts — session and Chrome status
  "Có vẻ đã đăng nhập": "Looks signed in",
  "Cần đăng nhập Google": "Needs Google sign-in",
  "Chưa rõ phiên": "Session unknown",
  "Chrome thường đang mở": "Plain Chrome is open",
  "Chrome đang mở": "Chrome is open",
  "Đang mở Chrome": "Opening Chrome",
  "Đang đóng": "Closing",
  "Chrome lỗi": "Chrome error",
  "Chrome đã tắt": "Chrome is closed",
  "Lỗi": "Error",
  "Proxy lỗi": "Proxy error",
  "Đang mở…": "Opening…",
  "Đang đăng nhập": "Signing in",
  "Cần đăng nhập": "Needs sign-in",
  "Đang mở": "Open",
  "Chrome nghỉ · Flow đang làm": "Chrome resting · Flow working",
  "Sẵn sàng": "Ready",
  "Đã tắt": "Closed",
  // domain/proxy.ts — parsing errors
  "Chưa nhập proxy": "Enter a proxy",
  "Proxy không được có khoảng trắng": "The proxy can't contain spaces",
  "Thiếu địa chỉ proxy": "The proxy address is missing",
  "Tên đăng nhập hoặc mật khẩu proxy bị mã hoá sai": "The proxy username or password is wrongly encoded",
  "Thiếu tên đăng nhập proxy trước dấu @": "The proxy username before @ is missing",
  "Cần dạng host:port, ví dụ 1.2.3.4:8080": "Use host:port, for example 1.2.3.4:8080",
  "Cổng phải là số từ 1 đến 65535": "The port must be a number from 1 to 65535",
  "Proxy có cả user@ và :user:pass — chỉ dùng một kiểu": "The proxy has both user@ and :user:pass — use only one form",
  "Cần dạng host:port:user:pass": "Use host:port:user:pass",
  // domain/network.ts
  "Chọn một múi giờ hợp lệ, ví dụ America/New_York": "Choose a valid time zone, for example America/New_York",
  "Chọn một ngôn ngữ": "Choose a language",
  "Chưa kiểm được proxy nên chưa biết múi giờ": "The proxy hasn't been checked yet, so the time zone is unknown",
  "Chưa kiểm được proxy nên chưa biết ngôn ngữ": "The proxy hasn't been checked yet, so the language is unknown",
  "không rõ nước": "unknown country",
  "giờ máy": "this PC's time",
  "Giờ của máy": "This PC's time",
  "ngôn ngữ của Chrome": "Chrome's language",
  // domain/identity.ts
  "Không rõ": "Unknown",
  "Không đọc được": "Couldn't read",
  "IP web thấy": "IP websites see",
  "Hồ sơ không dùng proxy — đây là IP của máy.": "This profile uses no proxy — this is your PC's IP.",
  "Trang kiểm IP không trả lời trong Chrome — thử lại sau.": "The IP check page didn't respond in Chrome — try again later.",
  "Web thấy đúng IP của proxy.": "Websites see the proxy's IP.",
  "IP khác lần kiểm proxy nhưng cùng nước — proxy xoay IP theo kết nối.": "A different IP than the proxy check, but the same country — the proxy rotates IPs per connection.",
  "Web thấy IP khác IP proxy — Chrome có thể không đi qua proxy này.": "Websites see a different IP than the proxy — Chrome may not be going through this proxy.",
  "Nước": "Country",
  "Theo IP của máy.": "From this PC's IP.",
  "Chưa đủ dữ liệu để so nước.": "Not enough data to compare countries.",
  "Khớp nước lúc mở Chrome.": "Same country as when Chrome opened.",
  "IP đã sang nước khác so với lúc mở Chrome — giờ/ngôn ngữ đang theo nước cũ. Đóng rồi mở lại Chrome.":
    "The IP moved to another country since Chrome opened — time and language still follow the old one. Close and reopen Chrome.",
  "Múi giờ": "Time zone",
  "Hồ sơ để giờ theo máy.": "The profile uses this PC's time.",
  "Trang thấy đúng giờ của hồ sơ.": "Websites see the profile's time.",
  "Trang thấy giờ khác giờ hồ sơ — đóng rồi mở lại Chrome.": "Websites see a different time than the profile — close and reopen Chrome.",
  "Ngôn ngữ": "Language",
  "Hồ sơ để ngôn ngữ theo Chrome.": "The profile keeps Chrome's language.",
  "Trang thấy đúng ngôn ngữ của hồ sơ.": "Websites see the profile's language.",
  "Ngôn ngữ trang khác hồ sơ — đóng rồi mở lại Chrome.": "The page language differs from the profile — close and reopen Chrome.",
  "Không thử được": "Couldn't test",
  "Trình duyệt không chạy được bài thử WebRTC.": "The browser couldn't run the WebRTC test.",
  "Không lộ địa chỉ": "No address exposed",
  "Không dùng proxy — WebRTC thấy mạng của máy.": "No proxy — WebRTC sees this PC's network.",
  "WebRTC không để lộ IP ngoài proxy.": "WebRTC exposes no IP outside the proxy.",
  "WebRTC để lộ địa chỉ ngoài proxy — đóng rồi mở lại Chrome để áp chính sách WebRTC.":
    "WebRTC exposes an address outside the proxy — close and reopen Chrome to apply the WebRTC policy.",
  "Web thấy đúng IP, nước, giờ và ngôn ngữ của hồ sơ.": "Websites see the profile's IP, country, time and language.",
  "Hồ sơ không dùng proxy — web thấy mạng của máy.": "This profile uses no proxy — websites see this PC's network.",
  // domain/bulk.ts
  "Tài khoản": "Account",
  "Không proxy · IP máy": "No proxy · this PC's IP",
  "Trùng proxy với dòng phía trên": "Same proxy as a row above",
  // domain/format.ts
  "chưa có": "never",
  "vừa xong": "just now",
  // context.tsx
  "Có lỗi không rõ — thử lại sau": "Something went wrong — try again later",
  "Chưa làm được": "Couldn't do that",
  // ui/captureFrame.ts
  "Không lấy được ảnh khung hình": "Couldn't capture the frame",
  "Máy không vẽ được khung hình": "This PC couldn't draw the frame",
  "Video tải quá lâu — thử lại": "The video took too long to load — try again",
  "Không mở được video để lấy khung cuối": "Couldn't open the video to take its last frame",
  "Video không có hình": "The video has no picture",
  "Không mở được ảnh": "Couldn't open the image",
  // ui/copyText.ts
  "Không sao chép được — chọn chữ rồi dùng phím tắt sao chép": "Couldn't copy — select the text and use your copy shortcut",
  // ui/Avatar.tsx — avatar names
  "Bảng clap": "Clapperboard",
  "Máy quay": "Camera",
  "Cuộn phim": "Film reel",
  "Ngôi sao": "Star",
  "Trăng": "Moon",
  "Nút phát": "Play button",
  "Vé xem phim": "Movie ticket",
  "Mây": "Cloud",
};

/** Vietnamese country and language names produced by Intl.DisplayNames(["vi"]) → English. */
let names: Map<string, string> | null = null;
function displayNames(): Map<string, string> {
  if (names) return names;
  names = new Map();
  try {
    const viR = new Intl.DisplayNames(["vi"], { type: "region" });
    const enR = new Intl.DisplayNames(["en"], { type: "region" });
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    for (const a of A)
      for (const b of A) {
        const code = a + b;
        const v = viR.of(code);
        const e = enR.of(code);
        if (v && e && v !== code) names.set(v, e);
      }
    const viL = new Intl.DisplayNames(["vi"], { type: "language" });
    const enL = new Intl.DisplayNames(["en"], { type: "language" });
    const tags = ["en", "en-US", "en-GB", "en-AU", "en-CA", "en-IN", "vi", "vi-VN", "ja", "ja-JP", "ko", "ko-KR", "zh", "zh-TW", "zh-CN", "zh-HK", "th", "th-TH", "id", "id-ID", "ms", "ms-MY", "de", "de-DE", "fr", "fr-FR", "es", "es-ES", "es-MX", "pt", "pt-BR", "pt-PT", "it", "it-IT", "nl", "nl-NL", "ru", "ru-RU", "pl", "pl-PL", "tr", "tr-TR", "ar", "hi", "hi-IN", "fil", "fil-PH", "sv", "da", "nb", "fi", "cs", "uk", "he", "el", "hu", "ro"];
    for (const tag of tags) {
      const v = viL.of(tag);
      const e = enL.of(tag);
      if (v && e && v !== tag) names.set(v, e);
    }
  } catch {
    /* Intl without display names: leave names untranslated */
  }
  return names;
}
const name = (v: string) => displayNames().get(v) ?? v;

const ago = (n: string, unit: string) => `${n} ${unit}${n === "1" ? "" : "s"} ago`;

export const PATTERNS: Pattern[] = [
  [/^Tên tối đa (\d+) ký tự$/, (n) => `Names can be at most ${n} characters`],
  [/^Ghi chú tối đa (\d+) ký tự$/, (n) => `Notes can be at most ${n} characters`],
  [/^Không hỗ trợ kiểu proxy "(.+)" — dùng http, https hoặc socks5$/, (s) => `Proxy type "${s}" isn't supported — use http, https or socks5`],
  [/^Địa chỉ "(.+)" không hợp lệ$/, (h) => `The address "${h}" isn't valid`],
  [/^Không xác định được múi giờ của IP proxy \((.+)\) — chọn múi giờ cố định trong Sửa hồ sơ$/, (w) => `Couldn't work out the proxy IP's time zone (${name(w)}) — choose a fixed time zone in Edit profile`],
  [/^Giờ của máy \(([^)]+)\)$/, (off) => `This PC's time (${off})`],
  [/^Giờ của máy( \([^)]+\))? · (.+)$/, (off, lang) => `This PC's time${off} · ${lang === "ngôn ngữ của Chrome" ? "Chrome's language" : name(lang)}`],
  [/^Giờ (.+?)( \(UTC[^)]*\))? · (.+)$/, (city, off, lang) => `${city} time${off} · ${lang === "ngôn ngữ của Chrome" ? "Chrome's language" : name(lang)}`],
  [/^Giờ (.+?)( \(UTC[^)]*\))?$/, (city, off) => `${city} time${off}`],
  [/^Không kiểm được proxy(?:: (.+))?\.$/, (e) => (e ? `Couldn't check the proxy: ${e}.` : "Couldn't check the proxy.")],
  [/^(\d+) địa chỉ$/, (n) => `${n} address${n === "1" ? "" : "es"}`],
  [/^Lộ (\d+) địa chỉ: (.+)$/, (n, list) => `${n} address${n === "1" ? "" : "es"} exposed: ${list}`],
  [/^(\d+) mục không khớp — xem từng dòng bên dưới\.$/, (n) => `${n} item${n === "1" ? "" : "s"} don't match — see each row below.`],
  [/^Ổn, nhưng (\d+) mục cần xem lại\.$/, (n) => `OK, but ${n} item${n === "1" ? "" : "s"} need a second look.`],
  [/^(\d+) giây trước$/, (n) => ago(n, "second")],
  [/^(\d+) phút trước$/, (n) => ago(n, "minute")],
  [/^(\d+) giờ trước$/, (n) => ago(n, "hour")],
  [/^(\d+) ngày trước$/, (n) => ago(n, "day")],
];

/** Last resort after every exact entry and pattern: Vietnamese country/language names from Intl. */
export const FALLBACK = (vi: string): string => name(vi);
