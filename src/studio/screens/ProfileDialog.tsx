import { useStudioText } from "../ui/Locale";
import { AlertTriangle, CheckCircle2, Globe2, KeyRound, ShieldCheck, XCircle } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { GOOGLE_SIGNIN_URL, type Profile, type ProxyChange, type ProxyCheck, type Snapshot } from "../api";
import { errorMessage, toast, useApi } from "../context";
import { formatLatency } from "../domain/format";
import { AVATAR_COUNT, PROFILE_NAME_MAX, signInMode, validateProfile } from "../domain/profile";
import { hostPort, maskProxy, parseProxy } from "../domain/proxy";
import { DEFAULT_NETWORK_PREFS, validateNetworkPrefs, type NetworkPrefs } from "../domain/network";
import { NetworkSection } from "./NetworkSection";
import { AVATARS } from "../ui/Avatar";
import { Button, cx, Dialog, Field, TextArea, TextInput } from "../ui/primitives";

type ProxyMode = "keep" | "set" | "none";

export function ProfileDialog({ open, onClose, editing, snap, onCreated }: { open: boolean; onClose: () => void; editing: Profile | null; snap: Snapshot; onCreated?: (p: Profile) => void }) {
  const t = useStudioText();
  const api = useApi();
  const ids = { name: useId(), note: useId(), proxy: useId() };
  const [avatar, setAvatar] = useState(0);
  const [name, setName] = useState("");
  const [note, setNote] = useState("");
  const [proxyMode, setProxyMode] = useState<ProxyMode>("set");
  const [proxyRaw, setProxyRaw] = useState("");
  const [touched, setTouched] = useState(false);
  const [check, setCheck] = useState<ProxyCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState<null | "save" | "open">(null);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [network, setNetwork] = useState<NetworkPrefs>(DEFAULT_NETWORK_PREFS);

  useEffect(() => {
    if (!open) return;
    setTouched(false);
    setCheck(null);
    setServerErrors({});
    setNetwork(editing?.network.prefs ?? DEFAULT_NETWORK_PREFS);
    if (editing) {
      setAvatar(editing.avatar);
      setName(editing.name);
      setNote(editing.note);
      setProxyMode(editing.proxy ? "keep" : "none");
      setProxyRaw("");
    } else {
      const used = new Set(snap.profiles.map((p) => p.avatar));
      setAvatar([...Array(AVATAR_COUNT).keys()].find((i) => !used.has(i)) ?? snap.profiles.length % AVATAR_COUNT);
      setName("");
      setNote("");
      setProxyMode("set");
      setProxyRaw("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  const others = snap.profiles.filter((p) => p.id !== editing?.id).map((p) => p.name);
  const v = validateProfile({ name, note, avatar }, others);
  const parsed = useMemo(() => (proxyMode === "set" && proxyRaw.trim() ? parseProxy(proxyRaw) : null), [proxyMode, proxyRaw]);
  const vaultBlocked = parsed?.ok && !!parsed.value.password && !snap.env.vault.available;
  const proxyError = proxyMode === "set" ? (!proxyRaw.trim() ? (touched ? t("Dán proxy, hoặc chọn Không dùng proxy", "Paste a proxy, or choose No proxy") : null) : parsed && !parsed.ok ? parsed.error : vaultBlocked ? t("Máy này không mã hoá được mật khẩu nên em chưa lưu proxy có mật khẩu", "This computer can't encrypt passwords, so a proxy with a password can't be saved") : null) : null;
  const nameError = touched || name ? (!v.ok ? v.errors.name : null) : null;
  const netErrors = validateNetworkPrefs(network);
  const canSubmit = v.ok && !(proxyMode === "set" && (!parsed || !parsed.ok || vaultBlocked)) && !Object.keys(netErrors).length;
  const shownNetErrors = { timezone: (touched || network.timezone.value ? netErrors.timezone : undefined) ?? serverErrors["timezone"], language: netErrors.language ?? serverErrors["language"] };
  const previewCheck = check?.ok ? check : proxyMode === "keep" && editing?.proxy?.lastCheck?.ok ? editing.proxy.lastCheck : null;

  useEffect(() => setCheck(null), [proxyRaw, proxyMode]);

  const proxyChange = (): ProxyChange => (proxyMode === "keep" ? { mode: "keep" } : proxyMode === "none" ? { mode: "none" } : { mode: "set", raw: proxyRaw });

  const runCheck = async () => {
    setChecking(true);
    try {
      setCheck(await api.checkProxy(proxyMode === "keep" && editing ? { profileId: editing.id } : { raw: proxyRaw }));
    } catch (e) {
      setCheck({ ok: false, checkedAt: Date.now(), error: errorMessage(e) });
    } finally {
      setChecking(false);
    }
  };

  const submit = async (andOpen: boolean) => {
    setTouched(true);
    if (!canSubmit) return;
    setSaving(andOpen ? "open" : "save");
    setServerErrors({});
    try {
      const input = { name, note, avatar, proxy: proxyChange(), network };
      if (editing) {
        await api.updateProfile(editing.id, input);
        const netChanged = JSON.stringify(network) !== JSON.stringify(editing.network.prefs);
        toast({ tone: "ok", title: t("Đã lưu hồ sơ", "Profile saved"), body: editing.chrome.state === "running" && (proxyMode !== "keep" || netChanged) ? t("Thay đổi áp dụng khi mở lại Chrome", "Changes apply the next time Chrome opens") : undefined });
        onClose();
      } else {
        const p = await api.createProfile(input);
        onClose();
        onCreated?.(p);
        if (andOpen) {
          const mode = signInMode(snap.settings);
          await api.startChrome(p.id, { url: GOOGLE_SIGNIN_URL, mode }).then(
            () =>
              toast(
                mode === "plain"
                  ? { tone: "ok", title: t(`Đã mở Chrome thường cho ${p.name}`, `Opened Plain Chrome for ${p.name}`), body: t("Anh đăng nhập Google trong cửa sổ vừa mở, xong bấm Xong, mở để làm việc trên thẻ hồ sơ.", "Sign in to Google in the window that just opened, then click Done, open to work on the profile card.") }
                  : { tone: "ok", title: t(`Đã mở Chrome cho ${p.name}`, `Opened Chrome for ${p.name}`), body: t("Anh đăng nhập Google trong cửa sổ vừa mở — lần sau chỉ cần bấm Mở Chrome.", "Sign in to Google in the window that just opened — next time, just click Open Chrome.") },
                8000,
              ),
            (e) => toast({ tone: "bad", title: t("Đã tạo hồ sơ nhưng chưa mở được Chrome", "Profile created, but Chrome couldn't open"), body: t(errorMessage(e)) }, 7000),
          );
        } else toast({ tone: "ok", title: t(`Đã tạo ${p.name}`, `Created ${p.name}`) });
      }
    } catch (e) {
      const fields = (e as { fields?: Record<string, string> }).fields;
      if (fields) setServerErrors(fields);
      else toast({ tone: "bad", title: t("Chưa lưu được", "Couldn't save"), body: errorMessage(e) });
    } finally {
      setSaving(null);
    }
  };

  const showCheck = proxyMode === "keep" ? !!editing?.proxy : proxyMode === "set" && parsed?.ok;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={editing ? t(`Sửa hồ sơ ${editing.name}`, `Edit profile ${editing.name}`) : t("Thêm hồ sơ Google", "Add a Google profile")}
      description={editing ? undefined : t("Mỗi hồ sơ là một Chrome riêng. Anh tự đăng nhập Google lần đầu trong cửa sổ đó.", "Each profile is its own Chrome. You sign in to Google yourself the first time, in that window.")}
      width={600}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("Huỷ", "Cancel")}
          </Button>
          {editing ? (
            <Button variant="primary" loading={saving === "save"} disabled={!!saving} onClick={() => void submit(false)}>
              {t("Lưu thay đổi", "Save changes")}
            </Button>
          ) : (
            <>
              <Button variant="secondary" loading={saving === "save"} disabled={!!saving} onClick={() => void submit(false)}>
                {t("Chỉ lưu", "Save only")}
              </Button>
              <Button variant="primary" loading={saving === "open"} disabled={!!saving} onClick={() => void submit(true)}>
                {t("Tạo và mở để đăng nhập", "Create and open to sign in")}
              </Button>
            </>
          )}
        </>
      }
    >
      <form
        className="flex flex-col gap-5 pb-1"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(!editing);
        }}
      >
        <div role="radiogroup" aria-label={t("Hình đại diện", "Avatar")} className="flex flex-wrap gap-2.5">
          {AVATARS.map((a, i) => (
            <button
              key={a.name}
              type="button"
              role="radio"
              aria-checked={avatar === i}
              aria-label={t(a.name)}
              title={t(a.name)}
              onClick={() => setAvatar(i)}
              className={cx("flex size-14 items-center justify-center rounded-full transition-[box-shadow,transform] duration-150 hover:scale-105", avatar === i ? "shadow-[0_0_0_2px_var(--color-surface),0_0_0_4px_var(--color-brand)]" : "")}
              style={{ background: a.tint }}
            >
              <img src={a.src} alt="" className="size-12 object-contain" draggable={false} />
            </button>
          ))}
        </div>

        <Field label={t("Tên gọi", "Name")} htmlFor={ids.name} error={nameError ?? serverErrors["name"]} hint={t("Chỉ để anh nhận ra trong app — không phải email Google.", "Only for you to recognise it in the app — not your Google email.")} aside={<span className="tabular text-[12px] text-ink-3">{[...name].length}/{PROFILE_NAME_MAX}</span>}>
          <TextInput id={ids.name} data-autofocus value={name} maxLength={PROFILE_NAME_MAX + 10} onChange={(e) => setName(e.target.value)} placeholder={t("Ví dụ: Kênh phong cảnh", "Example: Landscape channel")} invalid={!!(nameError ?? serverErrors["name"])} />
        </Field>

        <Field label={t("Ghi chú", "Note")} htmlFor={ids.note} error={!v.ok && v.errors.note ? v.errors.note : null}>
          <TextArea id={ids.note} rows={2} value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("Không bắt buộc — ví dụ: tài khoản Pro, dùng cho video 8 giây", "Optional — e.g. Pro account, used for 8-second videos")} />
        </Field>

        <section className="rounded-tile bg-canvas-deep/60 p-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <Globe2 className="size-4 text-ink-2" aria-hidden />
              Proxy
            </div>
            <div className="flex gap-1">
              {editing?.proxy && (
                <ModeChip on={proxyMode === "keep"} onClick={() => setProxyMode("keep")}>
                  {t("Giữ proxy cũ", "Keep current proxy")}
                </ModeChip>
              )}
              <ModeChip on={proxyMode === "set"} onClick={() => setProxyMode("set")}>
                {editing?.proxy ? t("Đổi proxy", "Change proxy") : t("Dùng proxy", "Use proxy")}
              </ModeChip>
              <ModeChip on={proxyMode === "none"} onClick={() => setProxyMode("none")}>
                {t("Không dùng proxy", "No proxy")}
              </ModeChip>
            </div>
          </div>

          <div className="mt-3">
            {proxyMode === "keep" && editing?.proxy && (
              <div className="flex items-center gap-2 rounded-field bg-surface px-3.5 py-2.5 font-mono text-[13px] text-ink">
                <KeyRound className="size-3.5 text-ink-3" aria-hidden />
                {maskProxy(editing.proxy)}
              </div>
            )}
            {proxyMode === "set" && (
              <Field
                label={t("Địa chỉ proxy", "Proxy address")}
                htmlFor={ids.proxy}
                error={proxyError ?? serverErrors["proxy"]}
                hint={
                  parsed?.ok ? (
                    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1 text-ok-ink">
                      <CheckCircle2 className="size-3.5" aria-hidden />
                      {parsed.value.scheme} · {hostPort(parsed.value)}
                      {parsed.value.username ? ` · user ${parsed.value.username}` : ""}
                      {parsed.value.password ? t("· có mật khẩu (sẽ mã hoá)", "· has a password (will be encrypted)") : ""}
                    </span>
                  ) : (
                    t("Nhận host:port, host:port:user:pass, user:pass@host:port hoặc socks5://user:pass@host:port.", "Accepts host:port, host:port:user:pass, user:pass@host:port or socks5://user:pass@host:port.")
                  )
                }
              >
                <TextInput
                  id={ids.proxy}
                  value={proxyRaw}
                  onChange={(e) => setProxyRaw(e.target.value)}
                  onBlur={() => proxyRaw && setTouched(true)}
                  placeholder="host:port:user:pass"
                  spellCheck={false}
                  autoComplete="off"
                  className="font-mono"
                  invalid={!!(proxyError ?? serverErrors["proxy"])}
                />
              </Field>
            )}
            {proxyMode === "none" && (
              <p className="flex items-start gap-2 text-[13px] leading-snug text-warn-ink">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                {t("Chrome của hồ sơ này sẽ dùng IP thật của máy. Nhiều tài khoản chung một IP dễ bị Google gom chung.", "This profile's Chrome will use this PC's real IP. Google can easily link many accounts on one IP.")}
              </p>
            )}
          </div>

          {showCheck && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Button size="sm" variant="secondary" icon={<ShieldCheck className="size-4" />} loading={checking} onClick={() => void runCheck()}>
                {t("Kiểm proxy", "Check proxy")}
              </Button>
              {check && (
                <div className={cx("flex min-w-0 flex-1 items-center gap-2 text-[13px]", check.ok ? "text-ok-ink" : "text-bad-ink")} role="status">
                  {check.ok ? <CheckCircle2 className="size-4 shrink-0" aria-hidden /> : <XCircle className="size-4 shrink-0" aria-hidden />}
                  <span className="truncate">{check.ok ? `${check.ip} · ${check.city ? `${check.city}, ` : ""}${check.country} · ${check.timezone} · ${formatLatency(check.latencyMs)}` : check.error}</span>
                </div>
              )}
            </div>
          )}
          {snap.env.mode === "demo" && showCheck && <p className="mt-2 text-[12px] text-ink-3">{t("Bản xem trước: kết quả kiểm là dữ liệu mẫu (IP dải tài liệu 203.0.113.x).", "Preview: check results are sample data (documentation IP range 203.0.113.x).")}</p>}
        </section>

        <NetworkSection value={network} onChange={setNetwork} errors={shownNetErrors} hasProxy={proxyMode !== "none"} check={previewCheck} />

        <button type="submit" className="hidden" aria-hidden tabIndex={-1} />
      </form>
    </Dialog>
  );
}

function ModeChip({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} className={cx("h-7 rounded-full px-3 text-[12px] font-medium transition-colors", on ? "bg-ink text-on-ink" : "text-ink-2 hover:bg-ink/5 hover:text-ink")}>
      {children}
    </button>
  );
}
