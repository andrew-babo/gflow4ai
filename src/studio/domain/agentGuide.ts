/**
 * The agent guide: what an AI agent (n8n, Claude Desktop, scripts) must know to drive Flow Studio safely.
 * One text for Settings → "Tải bộ hướng dẫn agent" and the MCP resource flowstudio://guide (AC-MCP-05).
 * It never contains a key.
 */
import { API_JSON_MAX_BYTES, API_LIST_MAX, API_RATE_PER_MIN, API_WAIT_MAX_SEC, apiBaseUrl } from "./apiRules";
import { EDIT_PRICE_UPLOAD, FLOW_MODELS, OMNI_MAX_INGREDIENTS, PRICES_OBSERVED, VEO_INGREDIENT_SLOTS, estimateCredits } from "./flow";

/** The 14 MCP tools (spec §5.8) with the one-line rule shown to agents; the server's tools/list must match. */
export const MCP_TOOLS = [
  ["flow_status", "Số hồ sơ sẵn sàng/bị giữ/đang chạy, hàng chờ, tổng credit còn. 0 credit."],
  ["flow_models", "Model, chế độ, tuỳ chọn và giá Flow đã đo. 0 credit."],
  ["flow_upload_reference", "Đưa ảnh (≤ 20 MB) hoặc video (≤ 1 GB, phải xác nhận quyền) vào app từ đường dẫn trên máy hoặc base64 → ref (không đọc thư mục của app). 0 credit."],
  ["flow_generate", "Tạo ảnh/video trên Flow — TỐN CREDIT theo bảng giá; bắt buộc request_id."],
  ["flow_get_job", "Trạng thái một việc của khoá này. 0 credit."],
  ["flow_wait_job", `Chờ việc đổi trạng thái, tối đa ${API_WAIT_MAX_SEC} giây. 0 credit.`],
  ["flow_list_jobs", "Liệt kê việc của khoá này, mới nhất trước. 0 credit."],
  ["flow_cancel_job", "Huỷ việc; credit Flow đã trừ không hoàn lại."],
  ["flow_extend_video", "Kéo dài video Veo hoặc Omni 1.2 thêm 4 giây (Flow nối bằng Omni 1.2 Flash; kết quả là video đã nối, cần còn tệp gốc trên máy) — 4 credit cho nguồn 360p, 12 credit cho nguồn 720p/Veo; bắt buộc request_id."],
  ["flow_edit_video", "Sửa một video Flow đã xong bằng câu lệnh (Flow sửa bằng Omni 1.2 Flash) — tính theo độ dài nguồn: 1 credit/giây ở 360p, 3 credit/giây ở 720p (video Veo 8 giây: 24); bắt buộc request_id."],
  ["flow_upscale", "Bản 1080p (Veo) hoặc 720p (Omni 360p) — Omni 1.2: 5 credit; model cũ: 0 credit; bắt buộc request_id."],
  ["flow_list_characters", "Nhân vật dùng chung trong app (tên, giọng). 0 credit."],
  ["flow_create_character", "Tạo nhân vật từ ảnh chân dung đã tải lên + giọng. 0 credit (dựng trên Flow khi dùng lần đầu)."],
  ["flow_list_voices", "30 giọng có sẵn của Flow kèm mô tả. 0 credit."],
] as const satisfies readonly (readonly [string, string])[];
export type McpToolName = (typeof MCP_TOOLS)[number][0];

function priceTable(): string {
  const rows: string[] = ["| Model | Loại | Tuỳ chọn | Credit mỗi đầu ra |", "|---|---|---|---|"];
  for (const m of FLOW_MODELS) {
    if (m.kind === "image") {
      rows.push(`| \`${m.id}\` | ảnh | tỉ lệ 16:9, 4:3, 1:1, 3:4, 9:16 | 0 |`);
    } else if (m.resolutions && m.durations) {
      const cells = m.resolutions.map((r) => `${r}: ${m.durations!.map((d) => `${d}s=${estimateCredits({ mode: "video_text", model: m.id, resolution: r, durationSec: d, count: 1 })}`).join(", ")}`);
      rows.push(`| \`${m.id}\` | video | \`resolution\` 360p/720p, \`durationSec\` ${m.durations.join("/")} | ${cells.join("; ")} |`);
    } else {
      rows.push(`| \`${m.id}\` | video | 8 giây 720p cố định | ${estimateCredits({ mode: "video_text", model: m.id, count: 1 })} |`);
    }
  }
  return rows.join("\n");
}

export function agentGuideMarkdown(opts: { port: number; version: string; remoteUrl?: string | null | undefined }, locale: "en" | "vi" = "vi"): string {
  const base = apiBaseUrl(opts.port);
  if (locale === "en") return englishAgentGuide(opts);
  return `# Flow Studio — hướng dẫn cho agent

Flow Studio ${opts.version} chạy trên máy của người dùng và tạo ảnh/video bằng Google Flow trong
Chrome thật của từng hồ sơ (tài khoản Google). API/MCP chỉ nghe trên \`${base}\` — chỉ chương trình trên
cùng máy gọi được. Trang web (có header \`Origin\`) luôn bị từ chối.

## Nguyên tắc bắt buộc
1. **Mỗi việc tạo tốn credit thật** của tài khoản Flow (bảng giá bên dưới, đo ngày ${PRICES_OBSERVED}).
   Trước khi bấm tạo, app đọc lại giá Flow hiện; giá cao hơn trần mỗi việc người dùng đặt thì việc dừng, không tốn credit.
2. **Luôn gửi \`Idempotency-Key\` (REST) hoặc \`request_id\` (MCP)** khi tạo việc. Gửi lại cùng khoá + cùng nội dung
   → nhận lại đúng việc cũ (không tạo thêm); cùng khoá mà khác nội dung → 409. Mạng lỗi thì gửi lại **cùng** khoá.
3. Không gửi lại việc đã có — dùng \`wait\` để chờ. Huỷ sau khi Flow đã nhận thì credit đã trừ không hoàn.
4. Mỗi khoá có thể có **trần credit/ngày** (429 \`daily_cap\`) và giới hạn **${API_RATE_PER_MIN} request/phút** (429 + \`Retry-After\`).
5. Khoá chỉ thấy việc, kết quả và tệp tham chiếu do chính nó tạo; nhân vật thì dùng chung cả app.

## Xác thực
Header \`Authorization: Bearer fsk_…\` (khoá tạo trong Cài đặt → API & agent; chỉ hiện một lần).
Quyền: \`read\` (xem, tải kết quả), \`generate\` (tải tham chiếu, tạo/huỷ việc), \`characters\` (tạo/sửa nhân vật).

## Luồng điển hình (REST)
\`\`\`bash
KEY=fsk_...   # khoá của bạn
curl -s ${base}/v1/status -H "Authorization: Bearer $KEY"
# 1. (tuỳ chọn) tải ảnh tham chiếu → {"ref":"<32 hex>"}
curl -s ${base}/v1/references -H "Authorization: Bearer $KEY" -H "Content-Type: image/png" --data-binary @anh.png
# 2. tạo việc
curl -s ${base}/v1/jobs -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \\
  -H "Idempotency-Key: kich-ban-42-canh-1" \\
  -d '{"mode":"video_text","model":"omni-1.1-flash","prompt":"Thuyền giấy trôi trên phố mưa","aspect":"16:9","count":1,"resolution":"360p","durationSec":4}'
# 3. chờ (≤ ${API_WAIT_MAX_SEC} giây mỗi lần, gọi lại tới khi status là done/failed/cancelled)
curl -s "${base}/v1/jobs/<id>/wait?timeout=${API_WAIT_MAX_SEC}" -H "Authorization: Bearer $KEY"
# 4. tải kết quả
curl -s -o ket-qua.mp4 ${base}/v1/outputs/<outputId>/content -H "Authorization: Bearer $KEY"
\`\`\`

## Tạo việc — \`POST /v1/jobs\`
| Trường | Ý nghĩa |
|---|---|
| \`mode\` | \`image\` · \`video_text\` · \`video_frames\` (khung đầu/cuối) · \`video_ingredients\` (thành phần) · \`video_edit\` (sửa video tải lên) |
| \`model\` | xem bảng giá; ảnh dùng model ảnh, video dùng model video |
| \`prompt\` | câu lệnh (≤ 4000 ký tự) |
| \`aspect\` | ảnh: 16:9, 4:3, 1:1, 3:4, 9:16 · video: 16:9, 9:16 |
| \`count\` | số đầu ra 1–4 (giá nhân theo số đầu ra) |
| \`resolution\`, \`durationSec\` | Omni 1.1 (4/6/8/10s) hoặc Omni 1.2 (3–15s) |
| \`startImage\`, \`endImage\` | ref ảnh cho \`video_frames\` (\`startImage\` bắt buộc) |
| \`references\` | ref ảnh tham chiếu (ảnh) hoặc thành phần (video) |
| \`characters\` | id nhân vật (từ \`GET /v1/characters\`) |
| \`editVideo\` | ref video cho \`video_edit\` (đã xác nhận quyền khi tải lên) |

Giới hạn thành phần: Omni tối đa ${OMNI_MAX_INGREDIENTS} mục; Veo Lite/Fast tối đa ${VEO_INGREDIENT_SLOTS} phần (mỗi nhân vật tính 2);
Veo Quality không nhận thành phần; ảnh tối đa 3 tham chiếu.

### Bảng giá (credit)
${priceTable()}

Việc tiếp theo trên một kết quả video (\`POST /v1/outputs/{id}/extend|edit|upscale\`, bắt buộc \`Idempotency-Key\`):
kéo dài (video Veo hoặc Omni 1.2, Flow nối thêm 4 giây bằng Omni 1.2 Flash): 4 credit cho nguồn 360p, 12 cho nguồn 720p/Veo · sửa bằng câu lệnh (một clip đã xong, Flow dùng Omni 1.2 Flash): 1 credit/giây nguồn ở 360p, 3 ở 720p (Veo 8 giây: 24)
(video tải lên: ước tính ${EDIT_PRICE_UPLOAD}) · bản nâng Omni 1.2: 5 credit, model cũ: 0 credit. Kết quả là video đã nối; cần giữ tệp gốc trên máy. Sửa/nối dừng trước tạo nếu Flow chọn phiên bản khác; chọn lại bản gốc trong lịch sử Flow. Mỗi kết quả trong \`outputs[].actions\` cho biết việc nào làm được.

## Trạng thái việc
\`queued\` (đang chờ hồ sơ rảnh — \`waitingReason\` cho biết vì sao) → \`running\` (\`stage\`: opening, project, settings, assets,
prompt, price, submitting, generating, downloading) → \`done\` | \`failed\` (\`error.code\`) | \`cancelled\`.
\`charged\` = credit Flow thật sự trừ (null khi chưa tới Flow).

## Lỗi
Dạng RFC 9457 (\`application/problem+json\`): \`type\`, \`title\`, \`status\`, \`detail\`, \`code\`, \`errors\` (theo trường).
| HTTP | code | Khi nào |
|---|---|---|
| 400 | \`idempotency_required\`, \`bad_request\` | thiếu Idempotency-Key, JSON hỏng |
| 401 | \`unauthorized\` | thiếu khoá, khoá sai hoặc đã thu hồi |
| 403 | \`forbidden\`, \`origin_forbidden\` | khoá thiếu quyền; request từ trang web |
| 404 | \`not_found\` | không có hoặc không thuộc khoá này |
| 409 | \`idempotency_conflict\`, \`no_profiles\`, \`busy\` | cùng khoá khác nội dung; chưa có hồ sơ; đang bận |
| 413 | \`too_large\` | JSON > ${API_JSON_MAX_BYTES / 1024} KB, ảnh > 20 MB, video > 1 GB |
| 421 | \`host_mismatch\` | gọi qua địa chỉ khác 127.0.0.1/localhost |
| 422 | \`invalid\`, \`rights_required\`, \`not_extendable\`, \`not_editable\`, \`not_upscalable\` | dữ liệu sai theo Flow |
| 429 | \`rate_limited\`, \`daily_cap\` | quá ${API_RATE_PER_MIN}/phút (đợi \`Retry-After\`); quá trần credit/ngày của khoá |
| 403 | \`remote_not_allowed\`, \`remote_file_path\` | gọi từ xa bằng khoá chưa bật “Dùng từ xa”; gửi \`file_path\` khi gọi từ xa |
| 401 | \`link_invalid\` | link tải hết hạn (1 giờ) hoặc khoá của link đã thu hồi — lấy lại việc để có link mới |

## Gọi từ xa (khi người dùng bật Truy cập từ xa)
${opts.remoteUrl ? `Địa chỉ hiện tại: \`${opts.remoteUrl}\` (MCP: \`${opts.remoteUrl}/mcp\`).` : "Người dùng bật trong Cài đặt → API & agent → Truy cập từ xa; app hiện địa chỉ \`https://…\` để dán vào agent."}
- Cùng REST/MCP, cùng luật credit và idempotency. Khoá phải bật **Dùng từ xa**; agent cloud (Claude.ai, ChatGPT…) có thể kết nối bằng OAuth: app mở trang cho phép, người dùng dán một khoá có Dùng từ xa.
- Không có \`file_path\` từ xa: gửi ảnh bằng \`data_base64\` (MCP) hoặc \`POST /v1/references\` (REST, cả video).
- Mỗi đầu ra có \`downloadUrl\` ký sẵn, mở được 1 giờ không cần header — đưa link này cho người dùng.
- Địa chỉ Đường tạm (\`*.trycloudflare.com\`) đổi mỗi lần bật; tên miền riêng thì cố định.

## Liệt kê
\`GET /v1/jobs?limit=${API_LIST_MAX}&cursor=…\` (mới nhất trước, \`nextCursor\` để lấy trang sau).

## MCP
Streamable HTTP tại \`${base}/mcp\`, cùng khoá (header Authorization). Công cụ:
${MCP_TOOLS.map(([n, d]) => `- \`${n}\` — ${d}`).join("\n")}

Mô tả OpenAPI 3.1 đầy đủ: \`${base}/v1/openapi.json\`.
`;
}

/** English download variant; Vietnamese remains the default for existing API/MCP callers. */
function englishAgentGuide(opts: { port: number; version: string; remoteUrl?: string | null | undefined }): string {
  const base = apiBaseUrl(opts.port);
  const tools = [
    "Ready, held, and running profiles, Queue, and remaining credits. 0 credits.",
    "Models, modes, options, and observed Flow prices. 0 credits.",
    "Upload an image (≤ 20 MB) or video (≤ 1 GB, rights confirmation required) from a local path or base64 to get a ref. Do not read app folders. 0 credits.",
    "Generate images/videos with Flow. Uses real credits; request_id required.",
    "Get a job owned by this key. 0 credits.",
    `Wait for a job status change, up to ${API_WAIT_MAX_SEC} seconds. 0 credits.`,
    "List this key's jobs, newest first. 0 credits.",
    "Cancel a job. Credits already charged by Flow are not refunded.",
    "Extend a Veo or Omni 1.2 video by 4 seconds (Flow extends with Omni 1.2 Flash; the result is the whole extended video, and the source file must still be on the machine). 4 credits for a 360p source, 12 for a 720p/Veo source; request_id required.",
    "Edit a completed Flow video with a prompt (Flow edits with Omni 1.2 Flash). Priced on the source length: 1 credit per second at 360p, 3 at 720p (an 8-second Veo video: 24); request_id required.",
    "Create a 1080p Veo or 720p Omni 360p version. Omni 1.2: 5 credits; older models: 0; request_id required.",
    "List shared Characters (names and voices). 0 credits.",
    "Create a character from an uploaded portrait and voice. 0 credits (built in Flow on first use).",
    "List Flow's 30 voices with descriptions. 0 credits.",
  ];
  const prices = FLOW_MODELS.map((m) => {
    if (m.kind === "image") return `| \`${m.id}\` | image | 16:9, 4:3, 1:1, 3:4, 9:16 | 0 |`;
    if (m.resolutions && m.durations) return `| \`${m.id}\` | video | resolution 360p/720p; durationSec ${m.durations.join("/")} | ${m.resolutions.map((r) => `${r}: ${m.durations!.map((d) => `${d}s=${estimateCredits({ mode: "video_text", model: m.id, resolution: r, durationSec: d, count: 1 })}`).join(", ")}`).join("; ")} |`;
    return `| \`${m.id}\` | video | fixed 8 seconds, 720p | ${estimateCredits({ mode: "video_text", model: m.id, count: 1 })} |`;
  }).join("\n");
  return `# Flow Studio — agent guide

Flow Studio ${opts.version} runs on your computer and generates images/videos through Google Flow in each profile's real Chrome. API/MCP listens only at \`${base}\`. Websites (Origin header) are always rejected.

## Required rules
1. Generation uses real Flow credits. Prices below were observed on ${PRICES_OBSERVED}. The app checks Flow's current price before submitting; jobs stop without spending credits if the price exceeds your per-job cap.
2. Always send Idempotency-Key (REST) or request_id (MCP). Retrying the same key and body returns the existing job; a different body returns 409. Retry network failures with the same key.
3. Never resubmit an existing job: wait for it. Cancellation after Flow accepts a job does not refund credits.
4. Keys can have a daily credits cap (429 daily_cap) and a ${API_RATE_PER_MIN} requests/minute limit (429 with Retry-After).
5. Each key sees only its own jobs, outputs, and references. Characters are shared across the app.

## Authentication
Use Authorization: Bearer fsk_… . Create a key in Settings → API & agent; it appears only once.
Scopes: read (view/download), generate (upload references, generate/cancel), characters (create/edit shared characters).

## REST workflow
1. GET ${base}/v1/status with your Authorization header.
2. Optionally POST ${base}/v1/references with Content-Type: image/png and the image as the binary body. Keep the returned ref. Video uploads require confirmed rights.
3. POST ${base}/v1/jobs with Content-Type: application/json, Authorization and Idempotency-Key headers.
Example body:
\`\`\`json
{"mode":"video_text","model":"omni-1.1-flash","prompt":"A paper boat floats along a rainy street","aspect":"16:9","count":1,"resolution":"360p","durationSec":4}
\`\`\`
4. GET ${base}/v1/jobs/<id>/wait?timeout=${API_WAIT_MAX_SEC} repeatedly until status is done/failed/cancelled.
5. GET ${base}/v1/outputs/<outputId>/content to download the result.

## Job fields
- mode: image, video_text, video_frames (first/last frame), video_ingredients, video_edit (uploaded video).
- model: choose an image or video model from the table.
- prompt: up to 4000 characters.
- aspect: images 16:9, 4:3, 1:1, 3:4, 9:16; videos 16:9 or 9:16.
- count: 1–4 outputs; multiply prices by count.
- resolution and durationSec: Omni 1.1 (4/6/8/10s) or Omni 1.2 (3–15s).
- startImage/endImage: image refs for video_frames; startImage is required.
- references: image references or video ingredients.
- characters: IDs from GET /v1/characters.
- editVideo: uploaded video ref with confirmed rights.
Omni allows ${OMNI_MAX_INGREDIENTS} ingredients; Veo Lite/Fast allows ${VEO_INGREDIENT_SLOTS} slots (each character uses 2). Veo Quality does not accept ingredients. Images allow up to 3 references.

## Prices (credits per output)
| Model | Kind | Options | Credits per output |
|---|---|---|---|
${prices}

Follow-up actions: POST /v1/outputs/{id}/extend|edit|upscale, with Idempotency-Key.
Extend a Veo or Omni 1.2 video by 4 seconds with Omni 1.2 Flash: 4 credits for a 360p source, 12 for a 720p/Veo source. Edit a completed clip with a prompt using Omni 1.2 Flash: 1 credit per source second at 360p, 3 at 720p (uploaded video: estimated ${EDIT_PRICE_UPLOAD}). Upscale: Omni 1.2 5 credits, older models 0. The result is the whole extended video; keep the source file. Edits/extensions stop before generation if Flow selects another version; select the source in Flow history. Check outputs[].actions for available actions.

## Job status
queued (waitingReason explains why) → running (stage: opening, project, settings, assets, prompt, price, submitting, generating, downloading) → done | failed (error.code) | cancelled.
charged is the actual Flow charge, or null before reaching Flow.

## Errors
RFC 9457 application/problem+json: type, title, status, detail, code, errors (by field).
- 400 idempotency_required / bad_request: missing key or malformed JSON.
- 401 unauthorized: missing, invalid, or revoked key.
- 403 forbidden / origin_forbidden: missing scope or website request.
- 404 not_found: missing or owned by another key.
- 409 idempotency_conflict / no_profiles / busy: different body, no profiles, or busy.
- 413 too_large: JSON > ${API_JSON_MAX_BYTES / 1024} KB, image > 20 MB, video > 1 GB.
- 421 host_mismatch: use 127.0.0.1 or localhost.
- 422 invalid / rights_required / not_extendable / not_editable / not_upscalable: invalid Flow inputs.
- 429 rate_limited / daily_cap: over ${API_RATE_PER_MIN}/minute (wait Retry-After) or the key's daily cap.
- 403 remote_not_allowed / remote_file_path: remote call with a key that lacks Remote use; file_path sent remotely.
- 401 link_invalid: the download link expired (1 hour) or its key was revoked — read the job again for a new link.

## Remote calls (when the user turns on Remote access)
${opts.remoteUrl ? `Current address: ${opts.remoteUrl} (MCP: ${opts.remoteUrl}/mcp).` : "The user turns it on in Settings → API & agent → Remote access; the app shows an https://… address to paste into the agent."}
- Same REST/MCP, same credit and idempotency rules. The key needs Remote use; cloud agents (Claude.ai, ChatGPT…) can connect with OAuth: the app opens an approval page where the user pastes a key with Remote use.
- No file_path remotely: send images as data_base64 (MCP) or POST /v1/references (REST, videos too).
- Every output has a signed downloadUrl that opens for 1 hour without a header — give that link to the user.
- A Quick tunnel address (*.trycloudflare.com) changes each time it starts; a custom domain stays fixed.

## Lists
GET /v1/jobs?limit=${API_LIST_MAX}&cursor=… returns newest first. Use nextCursor for the next page.

## MCP
Streamable HTTP: ${base}/mcp, with the same Authorization header.
${MCP_TOOLS.map(([name], i) => `- \`${name}\` — ${tools[i]}`).join("\n")}

Full OpenAPI 3.1 specification: ${base}/v1/openapi.json
`;
}
