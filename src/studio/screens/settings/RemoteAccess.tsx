/**
 * Settings → API & agent → Remote access (docs/build-2.3 AC-RMT-01/14/15, AC-OAU-06): the tunnel mode switch,
 * own-domain form (token stored encrypted, never shown back), live status, ready-to-paste connections and the
 * list of OAuth-connected apps. The same screen runs on the web preview with sample data.
 */
import { AlertTriangle, BookOpen, Cloud, Globe, Link2, RotateCw, Unplug } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { StudioError, type OAuthGrantView, type RemoteInput, type RemoteMode, type Snapshot } from "../../api";
import { errorMessage, toast, useAction, useApi, useNow } from "../../context";
import { SCOPE_LABEL } from "../../domain/apiRules";
import { relativeTime } from "../../domain/format";
import { REMOTE_MODE_HINT, REMOTE_MODE_LABEL, REMOTE_STATE_LABEL, remoteClientSnippets, TUNNEL_RESTART_DELAYS_SEC } from "../../domain/remote";
import { useNav } from "../../nav";
import { useStudioText } from "../../ui/Locale";
import { Button, cx, Dialog, Field, Pill, Segmented, TextArea, TextInput } from "../../ui/primitives";
import { Card, CopyButton } from "./apiParts";

type FieldErrors = Partial<Record<"hostname" | "token" | "port" | "mode", string>>;

export function RemoteCard({ snap }: { snap: Snapshot }) {
  const t = useStudioText();
  const api = useApi();
  const nav = useNav();
  const now = useNow(15_000);
  const r = snap.api.remote;
  const mac = snap.env.platform.startsWith("darwin");
  const [mode, setMode] = useState<RemoteMode>(r.mode);
  const [host, setHost] = useState(r.hostname ?? "");
  const [token, setToken] = useState("");
  const [replacing, setReplacing] = useState(!r.hasToken);
  const [port, setPort] = useState(String(r.port));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [busy, setBusy] = useState<string | null>(null);
  const hostId = useId();
  const tokenId = useId();
  const portId = useId();
  useEffect(() => setMode(r.mode), [r.mode]);
  useEffect(() => setPort(String(r.port)), [r.port]);
  useEffect(() => setReplacing(!r.hasToken), [r.hasToken]);
  useEffect(() => {
    if (r.hostname) setHost(r.hostname);
  }, [r.hostname]);

  const apply = async (key: string, input: RemoteInput, ok?: string) => {
    setBusy(key);
    setErrors({});
    try {
      await api.setRemoteAccess(input);
      setToken("");
      if (ok) toast({ tone: "ok", title: ok });
      return true;
    } catch (e) {
      if (e instanceof StudioError && e.fields) setErrors(Object.fromEntries(Object.entries(e.fields).map(([k, v]) => [k, t(String(v))])) as FieldErrors);
      toast({ tone: "bad", title: t("Chưa lưu được truy cập từ xa", "Could not save remote access"), body: t(errorMessage(e)) }, 6000);
      return false;
    } finally {
      setBusy(null);
    }
  };

  const pick = (m: RemoteMode) => {
    setErrors({});
    if (m === "named") {
      setMode("named");
      return;
    }
    setMode(m);
    void apply("mode", { mode: m }, m === "off" ? t("Đã tắt truy cập từ xa", "Remote access turned off") : t("Đang mở đường tạm Cloudflare…", "Opening a Cloudflare quick link…")).then((done) => {
      if (!done) setMode(r.mode);
    });
  };

  const retry = () => {
    setBusy("retry");
    api
      .retryRemote()
      .catch((e) => toast({ tone: "bad", title: t("Chưa thử lại được", "Could not retry"), body: t(errorMessage(e)) }, 6000))
      .finally(() => setBusy(null));
  };

  const saveNamed = () =>
    void apply("named", { mode: "named", hostname: host, ...(token.trim() ? { token } : {}) }, t("Đã lưu tên miền riêng — đang kết nối", "Own domain saved — connecting"));

  const portNum = Number(port);
  const showStatus = r.mode !== "off";
  const tone = r.simulated ? "warn" : r.state === "online" ? "ok" : r.state === "error" ? "bad" : r.state === "off" ? "idle" : "live";
  const statusPill = (
    <div className="flex flex-wrap items-center gap-2">
      {r.simulated && <Pill tone="warn">{t("Bản xem trước — không mở kết nối thật", "Preview — no real connection")}</Pill>}
      <Pill tone={r.simulated ? "idle" : tone} pulse={!r.simulated && ["downloading", "starting", "verifying", "retrying"].includes(r.state)}>
        {t(REMOTE_STATE_LABEL[r.state])}
      </Pill>
    </div>
  );

  return (
    <Card
      icon={<Globe className="size-4" />}
      title={t("Truy cập từ xa", "Remote access")}
      desc={mac
        ? t("Cho agent trên đám mây — Claude.ai, ChatGPT, n8n cloud, Make… — gọi app qua đường kết nối bảo mật của Cloudflare. Máy không mở cổng nào ra Internet; mọi việc vẫn chạy trên máy Mac này.", "Let cloud agents — Claude.ai, ChatGPT, n8n cloud, Make… — call the app through Cloudflare's secure connection. No port is opened to the Internet; all work still runs on this Mac.")
        : t("Cho agent trên đám mây — Claude.ai, ChatGPT, n8n cloud, Make… — gọi app qua đường kết nối bảo mật của Cloudflare. Máy không mở cổng nào ra Internet; mọi việc vẫn chạy trên máy Windows này.", "Let cloud agents — Claude.ai, ChatGPT, n8n cloud, Make… — call the app through Cloudflare's secure connection. No port is opened to the Internet; all work still runs on this Windows computer.")}
      aside={statusPill}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <Segmented
            label={t("Chế độ truy cập từ xa", "Remote access mode")}
            value={mode}
            onChange={pick}
            options={(["off", "quick", "named"] as const).map((m) => ({ value: m, label: t(REMOTE_MODE_LABEL[m]), icon: m === "off" ? undefined : m === "quick" ? <Cloud className="size-3.5" aria-hidden /> : <Globe className="size-3.5" aria-hidden />, disabled: !!busy }))}
          />
          <p className="min-w-[220px] flex-1 text-[12.5px] leading-snug text-ink-2">{t(REMOTE_MODE_HINT[mode])}</p>
        </div>

        {mode === "named" && (
          <div className="flex flex-col gap-4 rounded-tile border border-line bg-surface/60 p-4">
            <Field label={t("Tên miền công khai", "Public domain")} htmlFor={hostId} error={errors.hostname} hint={t("Tên miền con anh tạo cho app trong Cloudflare, ví dụ flow.tenmien.com.", "The subdomain you created for the app in Cloudflare, e.g. flow.yourdomain.com.")}>
              <TextInput id={hostId} value={host} placeholder="flow.example.com" autoComplete="off" spellCheck={false} invalid={!!errors.hostname} onChange={(e) => setHost(e.target.value)} />
            </Field>
            {r.hasToken && !replacing ? (
              <Field label={t("Token đường hầm", "Tunnel token")} error={errors.token}>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="flex h-11 min-w-[220px] flex-1 items-center gap-2 rounded-field border border-line bg-ok-soft/40 px-3.5 text-[13px] text-ink">
                    <span className="size-1.5 rounded-full bg-ok" aria-hidden />
                    {t("Đã lưu mã hoá trên máy", "Stored encrypted on this computer")} · {t("đường hầm", "tunnel")} <span className="font-mono">{r.tokenHint}…</span>
                  </span>
                  <Button size="md" variant="secondary" onClick={() => setReplacing(true)}>
                    {t("Thay token", "Replace token")}
                  </Button>
                  <Button size="md" variant="ghost" className="text-bad-ink hover:bg-bad-soft" loading={busy === "clear"} onClick={() => void apply("clear", { mode: "off", clearToken: true }, t("Đã xoá token và tắt truy cập từ xa", "Token removed and remote access turned off"))}>
                    {t("Xoá token", "Remove token")}
                  </Button>
                </div>
              </Field>
            ) : (
              <Field
                label={t("Token đường hầm", "Tunnel token")}
                htmlFor={tokenId}
                error={errors.token}
                hint={t("Dán token, hoặc dán nguyên lệnh cài đặt Cloudflare đưa — app tự lấy token trong đó. Token chỉ lưu mã hoá trên máy này và không hiện lại.", "Paste the token, or the whole install command Cloudflare shows — the app picks the token out of it. It is stored encrypted on this computer only and never shown again.")}
              >
                <TextArea id={tokenId} rows={3} value={token} autoComplete="off" spellCheck={false} className="font-mono text-[12px]" placeholder="eyJhIjoi…" invalid={!!errors.token} onChange={(e) => setToken(e.target.value)} />
              </Field>
            )}
            {!r.vaultAvailable && (
              <p className="flex items-start gap-2 rounded-tile bg-warn-soft px-3.5 py-2.5 text-[13px] text-warn-ink" role="alert">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                {mac ? t("Máy này chưa bật mã hoá của macOS nên không lưu được token", "macOS Keychain encryption is not available, so the token cannot be stored") : t("Máy này chưa bật mã hoá của Windows nên không lưu được token", "Windows encryption is not available on this computer, so the token cannot be stored")}
              </p>
            )}
            <div className="rounded-tile bg-canvas-deep/60 px-3.5 py-3 text-[12.5px] leading-relaxed text-ink-2">
              <p className="font-medium text-ink">{t("Trong Cloudflare (một lần):", "In Cloudflare (once):")}</p>
              <ol className="mt-1 list-decimal pl-5">
                <li>{t("Zero Trust › Networks › Tunnels › Create a tunnel › Cloudflared, đặt tên rồi chép token.", "Zero Trust › Networks › Tunnels › Create a tunnel › Cloudflared, name it and copy the token.")}</li>
                <li>
                  {t("Public Hostname: tên miền ở trên · Service: HTTP", "Public Hostname: the domain above · Service: HTTP")} <span className="font-mono text-ink">127.0.0.1:{r.port}</span>.
                </li>
                <li>{t("Không cần cài cloudflared hay chạy lệnh — app tự chạy đường hầm khi mở.", "No need to install cloudflared or run commands — the app runs the tunnel itself.")}</li>
              </ol>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" loading={busy === "named"} disabled={!host.trim() || (!r.hasToken && !token.trim()) || (replacing && r.hasToken && !token.trim() && r.mode === "named" && host.trim() === r.hostname)} onClick={saveNamed}>
                {r.mode === "named" ? t("Lưu thay đổi", "Save changes") : t("Lưu và kết nối", "Save and connect")}
              </Button>
              {r.mode !== "named" && (
                <Button variant="ghost" onClick={() => setMode(r.mode)}>
                  {t("Huỷ", "Cancel")}
                </Button>
              )}
              {replacing && r.hasToken && (
                <Button variant="ghost" onClick={() => (setReplacing(false), setToken(""))}>
                  {t("Giữ token cũ", "Keep current token")}
                </Button>
              )}
            </div>
          </div>
        )}

        {showStatus && <StatusPanel snap={snap} now={now} onRetry={retry} retrying={busy === "retry"} />}

        {r.mode !== "off" && r.url && r.state === "online" && <ConnectBlock base={r.url} quick={r.mode === "quick"} />}

        <details className="group rounded-tile border border-line px-4 py-2.5 text-[13px]">
          <summary className="cursor-pointer select-none font-medium text-ink-2 marker:text-ink-3">
            {t("Nâng cao", "Advanced")} · {t("cổng nhận", "receiving port")} <span className="tabular">{r.port}</span> · cloudflared {r.tunnelVersion}
          </summary>
          <div className="mt-3 flex flex-wrap items-end gap-3 pb-1.5">
            <div className="w-36">
              <Field label={t("Cổng nhận từ xa", "Remote receiving port")} htmlFor={portId} error={errors.port}>
                <TextInput id={portId} inputMode="numeric" value={port} invalid={!!errors.port} onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, "").slice(0, 5))} />
              </Field>
            </div>
            <Button variant="secondary" disabled={!port || port === String(r.port)} loading={busy === "port"} onClick={() => void apply("port", { mode: r.mode, port: portNum }, t(`Đã đổi cổng nhận sang ${portNum}`, `Receiving port changed to ${portNum}`))}>
              {t("Đổi cổng", "Change port")}
            </Button>
            <p className="min-w-[220px] flex-1 pb-2.5 text-[12px] leading-snug text-ink-3">
              {t(
                "Cổng nội bộ đường hầm chuyển yêu cầu vào (chỉ 127.0.0.1, khác cổng API). Chương trình kết nối là bản cloudflared chính thức, ghim phiên bản và kiểm mã SHA-256 mỗi lần chạy.",
                "The local port the tunnel forwards to (127.0.0.1 only, not the API port). The connector is the official cloudflared, pinned and SHA-256 checked before every start.",
              )}
            </p>
          </div>
        </details>

        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] leading-snug text-ink-3">
          <span>{t("Chỉ khoá bật “Dùng từ xa” mới gọi được qua địa chỉ này; gọi từ xa không nhận đường dẫn tệp trên máy.", "Only keys with “Remote use” on work at this address; remote calls cannot use file paths on this computer.")}</span>
          <button type="button" className="inline-flex items-center gap-1 font-medium text-brand-ink hover:underline" onClick={() => nav.openGuide("remote-access")}>
            <BookOpen className="size-3.5" aria-hidden />
            {t("Đọc hướng dẫn", "Read the guide")}
          </button>
        </p>
      </div>
    </Card>
  );
}

function StatusPanel({ snap, now, onRetry, retrying }: { snap: Snapshot; now: number; onRetry: () => void; retrying: boolean }) {
  const t = useStudioText();
  const { busy, run } = useAction();
  const api = useApi();
  const r = snap.api.remote;
  const msg = r.error ? t(r.error.replace("<cổng nhận>", String(r.port))) : null;
  return (
    <div className={cx("flex flex-col gap-2.5 rounded-tile px-4 py-3", r.state === "error" ? "bg-bad-soft" : r.state === "online" ? "bg-ok-soft/60" : "bg-ink/4")} aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
        <span className={cx("font-medium", r.state === "error" ? "text-bad-ink" : r.state === "online" ? "text-ok-ink" : "text-ink")}>{t(REMOTE_STATE_LABEL[r.state])}</span>
        {r.state === "retrying" && r.attempt > 0 && (
          <span className="tabular text-ink-2">
            {t("lần thử", "attempt")} {r.attempt}/{TUNNEL_RESTART_DELAYS_SEC.length}
          </span>
        )}
        {r.since && <span className="text-ink-3">{t(relativeTime(r.since, now))}</span>}
        <span className="flex-1" />
        {r.state === "waiting_api" && (
          <Button size="sm" variant="primary" loading={busy === "api"} onClick={() => void run("api", () => api.setApiServer({ enabled: true, port: snap.api.port }), t("Đã bật máy chủ API", "API server started"))}>
            {t("Bật máy chủ API", "Start API server")}
          </Button>
        )}
        {(r.state === "error" || r.state === "retrying") && (
          <Button size="sm" variant="secondary" icon={<RotateCw className="size-3.5" aria-hidden />} loading={retrying} onClick={onRetry}>
            {t("Thử lại", "Try again")}
          </Button>
        )}
      </div>
      {r.state === "downloading" && (
        <div className="h-1.5 overflow-hidden rounded-full bg-ink/8" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round((r.progress ?? 0) * 100)} aria-label={t("Đang tải chương trình kết nối", "Downloading the connector")}>
          <div className="h-full rounded-full bg-brand transition-[width] duration-300" style={{ width: `${Math.round((r.progress ?? 0) * 100)}%` }} />
        </div>
      )}
      {msg && r.state !== "online" && (
        <p className={cx("text-[13px] leading-snug", r.state === "error" ? "text-bad-ink" : "text-ink-2")} role={r.state === "error" ? "alert" : undefined}>
          {msg}
        </p>
      )}
      {r.url && r.state !== "online" && r.state !== "error" && (
        <p className="font-mono text-[12px] text-ink-3">{r.url}</p>
      )}
    </div>
  );
}

type ClientTab = "oauth" | "claudeCode" | "json" | "codex" | "curl";

function ConnectBlock({ base, quick }: { base: string; quick: boolean }) {
  const t = useStudioText();
  const s = remoteClientSnippets(base);
  const [tab, setTab] = useState<ClientTab>("oauth");
  const code = tab === "claudeCode" ? s.claudeCode : tab === "json" ? s.json : tab === "codex" ? s.codex : tab === "curl" ? s.curl : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid gap-2.5">
        <AddressRow label={t("Địa chỉ công khai", "Public address")} value={base} />
        <AddressRow label={t("Địa chỉ MCP", "MCP address")} value={s.mcpUrl} />
      </div>
      {quick && (
        <p className="flex items-start gap-2 rounded-tile bg-warn-soft px-3.5 py-2.5 text-[12.5px] leading-snug text-warn-ink">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("Đường tạm đổi địa chỉ mỗi lần bật lại hoặc mở lại app — nhớ cập nhật ở agent. Dùng Tên miền riêng để địa chỉ cố định.", "A quick link changes every time it restarts or the app reopens — update it in your agent. Use your own domain for a fixed address.")}
        </p>
      )}
      <div className="flex flex-col gap-2.5 rounded-tile border border-line p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
            <Link2 className="size-4 text-brand-ink" aria-hidden />
            {t("Kết nối agent", "Connect an agent")}
          </span>
          <Segmented
            size="sm"
            label={t("Kiểu kết nối", "Connection type")}
            value={tab}
            onChange={setTab}
            options={[
              { value: "oauth", label: "Claude.ai · ChatGPT" },
              { value: "claudeCode", label: "Claude Code" },
              { value: "json", label: "Cursor · JSON" },
              { value: "codex", label: "Codex" },
              { value: "curl", label: "n8n · curl" },
            ]}
          />
        </div>
        {tab === "oauth" ? (
          <ol className="list-decimal pl-5 text-[13px] leading-relaxed text-ink-2">
            <li>{t("Trong agent, thêm “custom connector” / MCP từ xa và dán Địa chỉ MCP ở trên (không cần điền client ID).", "In the agent, add a “custom connector” / remote MCP and paste the MCP address above (no client ID needed).")}</li>
            <li>{t("Trình duyệt mở trang “GFlow4AI · Kết nối agent”: dán một khoá có bật Dùng từ xa rồi bấm Cho phép.", "Your browser opens “GFlow4AI · Connect agent”: paste a key with Remote use on, then click Allow.")}</li>
            <li>{t("Kết nối dùng đúng quyền và trần credit của khoá, hiện ở mục Ứng dụng đã kết nối bên dưới và ngắt được bất cứ lúc nào.", "The connection gets exactly that key's permissions and credit cap, appears under Connected apps below and can be disconnected any time.")}</li>
          </ol>
        ) : (
          <>
            <pre className="scroll-area max-h-48 overflow-auto rounded-tile bg-canvas-deep/70 px-4 py-3 font-mono text-[12px] leading-relaxed text-ink">{code}</pre>
            <div className="flex flex-wrap items-center gap-2">
              <CopyButton text={code!} />
              <span className="text-[12px] text-ink-3">{t("Thay fsk_… bằng khoá có bật Dùng từ xa.", "Replace fsk_… with a key that has Remote use on.")}</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function AddressRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[12px] font-medium text-ink-2">{label}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code className="flex h-10 min-w-0 flex-1 select-all items-center overflow-x-auto whitespace-nowrap rounded-field border border-line-strong bg-surface px-3 font-mono text-[12.5px] text-ink">{value}</code>
        <CopyButton text={value} />
      </div>
    </div>
  );
}

// ───────────── connected apps ─────────────

export function ConnectedAppsCard({ grants }: { grants: OAuthGrantView[] }) {
  const t = useStudioText();
  const now = useNow(30_000);
  const [revoking, setRevoking] = useState<OAuthGrantView | null>(null);
  return (
    <Card
      icon={<Unplug className="size-4" />}
      title={t("Ứng dụng đã kết nối", "Connected apps")}
      desc={t("Agent đăng nhập bằng OAuth qua địa chỉ từ xa. Mỗi kết nối dùng quyền và trần credit của khoá đã dán; thu hồi khoá cũng ngắt kết nối.", "Agents that signed in with OAuth through the remote address. Each uses the pasted key's permissions and credit cap; revoking the key disconnects it too.")}
    >
      {grants.length === 0 ? (
        <div className="rounded-tile border border-dashed border-line-strong px-4 py-6 text-center text-[13px] text-ink-2">{t("Chưa có ứng dụng nào kết nối. Khi Claude.ai hay ChatGPT kết nối, chúng hiện ở đây.", "No apps connected yet. When Claude.ai or ChatGPT connect, they appear here.")}</div>
      ) : (
        <ul className="flex flex-col divide-y divide-line rounded-tile border border-line" aria-label={t("Ứng dụng đã kết nối", "Connected apps")}>
          {grants.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-3 text-[13px]">
              <div className="min-w-[180px] flex-1">
                <div className="font-medium text-ink">{g.clientName}</div>
                <div className="text-[12px] text-ink-3">
                  {g.redirectHost} · {t("khoá", "key")} “{g.keyName}” · {g.scopes.map((s) => t(SCOPE_LABEL[s])).join(", ")}
                </div>
              </div>
              <div className="text-[12px] text-ink-2" title={new Date(g.createdAt).toLocaleString("vi-VN")}>
                {g.lastUsedAt ? `${t("dùng", "used")} ${t(relativeTime(g.lastUsedAt, now))}` : t("chưa dùng", "not used yet")}
              </div>
              <Button size="sm" variant="ghost" className="text-bad-ink hover:bg-bad-soft" onClick={() => setRevoking(g)}>
                {t("Ngắt kết nối", "Disconnect")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <RevokeGrantDialog grant={revoking} onClose={() => setRevoking(null)} />
    </Card>
  );
}

function RevokeGrantDialog({ grant, onClose }: { grant: OAuthGrantView | null; onClose: () => void }) {
  const t = useStudioText();
  const api = useApi();
  const { busy, run } = useAction();
  return (
    <Dialog
      open={!!grant}
      onClose={onClose}
      width={480}
      title={grant ? t(`Ngắt kết nối “${grant.clientName}”?`, `Disconnect “${grant.clientName}”?`) : ""}
      description={t("Ứng dụng bị từ chối ngay ở lần gọi kế tiếp và phải đăng nhập lại. Khoá vẫn dùng được cho các kết nối khác.", "The app is refused on its next call and must sign in again. The key keeps working for other connections.")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("Giữ lại", "Keep")}
          </Button>
          <Button variant="danger" loading={busy === "grant"} onClick={() => void run("grant", () => api.revokeOAuthGrant(grant!.id), t("Đã ngắt kết nối", "Disconnected")).then(onClose)}>
            {t("Ngắt kết nối", "Disconnect")}
          </Button>
        </>
      }
    />
  );
}
