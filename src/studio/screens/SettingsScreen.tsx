import { CHROME_HOLD_DEFAULT, CHROME_HOLD_OPTIONS, CHROME_IDLE_DEFAULT, CHROME_IDLE_OPTIONS } from "../domain/chromeIdle";
import { useStudioText, useStudioLocale, useSetStudioLocale } from "../ui/Locale";
import { Bot, Coins, Cpu, FolderOpen, Gauge, Info, LockKeyhole, MonitorSmartphone, Sparkles } from "lucide-react";
import { useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { GlassMode, Snapshot, ThumbInterval, WaitMode } from "../api";
import { useAction, useApi } from "../context";
import { lightScopeText } from "../domain/lightwait";
import { MAX_RUNNING_LIMIT } from "../domain/profile";
import { Button, cx, IconButton, Pill, Segmented, Switch } from "../ui/primitives";
import type { SettingsTabId } from "../nav";
import { ApiSettings } from "./settings/ApiSettings";
import { MakerCard } from "../ui/MakerCredit";

export type SettingsTab = SettingsTabId;
const TABS: { id: SettingsTab; label: { vi: string; en: string } }[] = [
  { id: "general", label: { vi: "Chung", en: "General" } },
  { id: "chrome", label: { vi: "Chrome", en: "Chrome" } },
  { id: "auto", label: { vi: "Tạo tự động", en: "Automation" } },
  { id: "api", label: { vi: "API & agent", en: "API & agent" } },
  { id: "about", label: { vi: "Giới thiệu", en: "About" } },
];

export function SettingsScreen({ snap, initialTab = "general" }: { snap: Snapshot; initialTab?: SettingsTab }) {
  const t = useStudioText();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = TABS.findIndex((t) => t.id === tab);
    const next = e.key === "ArrowRight" ? TABS[(i + 1) % TABS.length] : e.key === "ArrowLeft" ? TABS[(i - 1 + TABS.length) % TABS.length] : e.key === "Home" ? TABS[0] : e.key === "End" ? TABS[TABS.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    setTab(next.id);
    tabRefs.current[next.id]?.focus();
  };

  return (
    <div className={cx("mx-auto flex w-full flex-col gap-6 px-8 pb-12 pt-10", tab === "api" ? "max-w-[1120px]" : "max-w-[880px]")}>
      <header>
        <h1 className="text-[32px] font-semibold leading-tight tracking-tight text-ink">{t("Cài đặt", "Settings")}</h1>
        <p className="mt-1 text-sm text-ink-2">{t("Mọi thứ lưu trên máy này. App không có máy chủ riêng trên mạng và không cần tài khoản Flow Studio.", "Everything is stored on this PC. The app has no online server of its own and needs no Flow Studio account.")}</p>
      </header>
      <div role="tablist" aria-label={t("Nhóm cài đặt", "Settings categories")} onKeyDown={onKeyDown} className="-mt-1 flex flex-wrap gap-1">
        {TABS.map((item) => (
          <button
            key={item.id}
            ref={(el) => {
              tabRefs.current[item.id] = el;
            }}
            type="button"
            role="tab"
            id={`settings-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`settings-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            onClick={() => setTab(item.id)}
            className={cx(
              "h-10 rounded-full px-4 text-sm font-medium transition-colors duration-150",
              tab === item.id ? "glass-card text-ink shadow-sm" : "text-ink-2 hover:bg-ink/5 hover:text-ink",
            )}
          >
            {t(item.label.vi, item.label.en)}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`settings-panel-${tab}`} aria-labelledby={`settings-tab-${tab}`} className="flex flex-col gap-6">
        {tab === "general" && <GeneralTab snap={snap} />}
        {tab === "chrome" && <ChromeTab snap={snap} />}
        {tab === "auto" && <AutoTab snap={snap} />}
        {tab === "api" && <ApiSettings snap={snap} />}
        {tab === "about" && <AboutTab snap={snap} onOpenApi={() => setTab("api")} />}
      </div>
    </div>
  );
}

/** What each way of waiting does, in the words of the person choosing (docs/build-2.1/spec.md). */
const WAIT_HINT: Record<WaitMode, { vi: string; en: string }> = {
  full: { vi: "Chrome giữ trang Flow cho tới khi tải xong kết quả, như trước giờ.", en: "Chrome keeps Flow open until your results finish downloading, as before." },
  light: { vi: "Flow nhận việc rồi thì Chrome chỉ giữ một trang rất nhẹ và tự hỏi Flow đã xong chưa — đỡ khoảng một nửa RAM. Có gì lạ, em mở lại Flow theo dõi tiếp đúng việc đó, không tạo lại.", en: "Once Flow accepts your job, Chrome keeps only a light page and checks for completion — using about half the RAM. If anything goes wrong, Flow reopens to track the same job, without generating again." },
  closed: { vi: "Flow nhận việc rồi thì em tắt hẳn Chrome của hồ sơ, hỏi Flow qua đúng proxy của hồ sơ và tải kết quả về. Chrome đang được anh dùng thì em không tắt. Có gì lạ, em mở lại Flow theo dõi tiếp đúng việc đó, không tạo lại.", en: "Once Flow accepts your job, the profile's Chrome closes. Flow is checked through the profile's proxy and results are downloaded. Chrome stays open if you are using it. If anything goes wrong, Flow reopens to track the same job, without generating again." },
};

function useSettingsSave() {
  const api = useApi();
  const { busy, run } = useAction();
  const set = (patch: Parameters<typeof api.updateSettings>[0]) => void run("save", () => api.updateSettings(patch));
  return { api, busy, run, set };
}

function ChromeTab({ snap }: { snap: Snapshot }) {
  const t = useStudioText();
  const { api, busy, run, set } = useSettingsSave();
  const s = snap.settings;
  const env = snap.env;
  const mac = env.platform.startsWith("darwin");
  return (
      <Section icon={<MonitorSmartphone className="size-4" />} title="Chrome" desc={t("Mỗi hồ sơ chạy một Chrome Stable thật với thư mục dữ liệu riêng.", "Each profile runs real Chrome Stable with its own data folder.")}>
        <Row label={t("Trình duyệt", "Browser")} hint={env.chrome.path ?? t("Chưa tìm thấy Chrome trên máy", "Chrome not found on this computer")}>
          <div className="flex items-center gap-2">
            {env.chrome.found ? <Pill tone="ok">{env.chrome.version ? `Chrome ${env.chrome.version}` : t("Đã tìm thấy", "Found")}</Pill> : <Pill tone="bad">{t("Chưa có Chrome", "Chrome not installed")}</Pill>}
            {api.pickChromePath && (
              <Button size="sm" variant="secondary" onClick={() => void run("pick", async () => (await api.pickChromePath?.()) ?? null)}>
                {mac ? t("Chọn ứng dụng Chrome", "Choose Chrome app") : t("Chọn chrome.exe", "Choose chrome.exe")}
              </Button>
            )}
          </div>
        </Row>
        <Row
          label={t("Đăng nhập Google bằng", "Sign in to Google with")}
          hint={
            s.signInPlain
              ? t("Chrome thường: app không gắn điều khiển khi anh gõ mật khẩu, như tự mở Chrome. Vẫn đi qua proxy và giữ ngôn ngữ; không có hình xem trực tiếp, giờ là giờ của máy. Xong bấm Xong, mở để làm việc.", "Plain Chrome: no app control while you enter your password, just like opening Chrome yourself. Your proxy and language stay active; live previews are unavailable and time follows your computer. When finished, select Done, open for work.")
              : t("Chrome có điều khiển: xem được màn hình và giờ khớp IP ngay khi đăng nhập.", "Controlled Chrome: live previews and time matched to your IP are available during sign-in.")
          }
        >
          <Segmented<"plain" | "control">
            label={t("Đăng nhập Google bằng", "Sign in to Google with")}
            value={s.signInPlain ? "plain" : "control"}
            onChange={(v) => set({ signInPlain: v === "plain" })}
            options={[
              { value: "plain", label: t("Chrome thường", "Plain Chrome") },
              { value: "control", label: t("Có điều khiển", "Controlled Chrome") },
            ]}
          />
        </Row>
        <Row
          label={t("Chrome làm việc chạy gọn trong app", "Keep working Chrome inside the app")}
          hint={
            s.parkChrome
              ? t("Chrome có điều khiển mở ngoài màn hình, anh xem trong app; bấm Lấy Chrome ra khi cần thao tác. Chrome thường để đăng nhập luôn hiện ra.", "Controlled Chrome opens off-screen, visible inside the app. Click Take Chrome out when you need to use it directly. Plain Chrome for sign-in always stays visible.")
              : t("Chrome có điều khiển hiện cửa sổ như bình thường.", "Controlled Chrome appears in a normal window.")
          }
        >
          <Switch label={t("Chrome làm việc chạy gọn trong app", "Keep working Chrome inside the app")} checked={s.parkChrome} onChange={(v) => set({ parkChrome: v })} />
        </Row>
        <Row label={t("Mở cùng lúc tối đa", "Maximum open at once")} hint={t("Mỗi Chrome cần khoảng 400–800 MB RAM. Máy 10 GB RAM nên để 6–8.", "Each Chrome uses about 400–800 MB of RAM. For 10 GB RAM, choose 6–8.")}>
          <div className="inline-flex h-10 items-center rounded-full border border-line-strong bg-surface">
            <IconButton label={t("Giảm", "Decrease")} size="sm" variant="quiet" disabled={s.maxRunning <= 1 || busy === "save"} onClick={() => set({ maxRunning: s.maxRunning - 1 })}>
              −
            </IconButton>
            <span className="tabular w-10 text-center text-sm font-semibold text-ink" aria-live="polite">
              {s.maxRunning}
            </span>
            <IconButton label={t("Tăng", "Increase")} size="sm" variant="quiet" disabled={s.maxRunning >= MAX_RUNNING_LIMIT || busy === "save"} onClick={() => set({ maxRunning: s.maxRunning + 1 })}>
              +
            </IconButton>
          </div>
        </Row>
      </Section>
  );
}

function AutoTab({ snap }: { snap: Snapshot }) {
  const t = useStudioText();
  const { api, busy, run, set } = useSettingsSave();
  const s = snap.settings;
  const env = snap.env;
  return (
      <Section icon={<Coins className="size-4" />} title={t("Tạo tự động", "Automation")} desc={t("Hàng đợi chạy lần lượt từng việc trên mỗi hồ sơ, đọc giá Flow báo trước khi bấm tạo.", "The queue runs jobs in order on each profile and checks Flow's price before generating.")}>
        <Row label={t("Trần credit mỗi việc", "Credits cap per job")} hint={t("Flow báo giá cao hơn thì việc dừng trước khi tạo. Omni 4–15, Veo Lite 10, Fast 20, Quality 100 (đã nhân số đầu ra).", "If Flow quotes more, the job stops before generating. Omni 4–15, Veo Lite 10, Fast 20, Quality 100 (multiplied by output count).")}>
          <Stepper value={s.jobCreditCap} min={0} max={1000} step={s.jobCreditCap >= 100 ? 10 : 1} unit="credit" label={t("Trần credit mỗi việc", "Credits cap per job")} disabled={busy === "save"} onChange={(v) => set({ jobCreditCap: v })} />
        </Row>
        <Row label={t("Trần credit mỗi ngày (mỗi hồ sơ)", "Daily credits cap (per profile)")} hint={t("0 = không giới hạn. Tính theo ngày trên máy này.", "0 = unlimited. Uses this computer's calendar day.")}>
          <Stepper value={s.dailyCreditCap} min={0} max={100000} step={10} unit={s.dailyCreditCap ? "credit" : "không giới hạn"} label={t("Trần credit mỗi ngày", "Daily credits cap")} disabled={busy === "save"} onChange={(v) => set({ dailyCreditCap: v })} />
        </Row>
        <Row label={t("Hồ sơ tạo cùng lúc", "Profiles generating at once")} hint={t("Số hồ sơ cùng gửi việc tạo một lúc (mỗi hồ sơ một việc). Khác với số Chrome được mở.", "Profiles submitting jobs at once (one job per profile). Separate from the number of open Chrome instances.")}>
          <Stepper value={s.maxConcurrent} min={1} max={20} step={1} unit="hồ sơ" label={t("Hồ sơ tạo cùng lúc", "Profiles generating at once")} disabled={busy === "save"} onChange={(v) => set({ maxConcurrent: v })} />
        </Row>
        <Row label={t("Việc cùng lúc mỗi hồ sơ", "Jobs at once per profile")} hint={s.waitMode === "closed" ? t("Hồ sơ nhận việc kế tiếp sau khi Flow đã nhận việc trước và Chrome đã tắt chờ. Mặc định 1; tăng sẽ bấm tạo dày hơn trên cùng tài khoản Google.", "A profile takes its next job once Flow accepts the previous one and Chrome closes to wait. Default: 1. Higher values submit jobs more frequently on the same Google account.") : t("Chỉ áp dụng khi chọn “Tắt Chrome” lúc chờ; hiện mỗi hồ sơ một việc.", "Only applies with Close Chrome while waiting; currently one job per profile.")}>
          <Stepper value={s.jobsPerProfile ?? 1} min={1} max={4} step={1} unit="việc" label={t("Việc cùng lúc mỗi hồ sơ", "Jobs at once per profile")} disabled={busy === "save" || s.waitMode !== "closed"} onChange={(v) => set({ jobsPerProfile: v })} />
        </Row>
        <Row label={t("Mục mỗi dự án làm việc", "Items per working project")} hint={t("App tạo dự án Flow mới mỗi ngày, hoặc sớm hơn khi dự án đã có chừng này mục app tạo — Flow mở nhanh hơn khi dự án gọn.", "A new Flow project is created daily, or sooner when it reaches this many app-created items. Smaller projects open faster.")}>
          <Stepper value={s.workItemsLimit} min={10} max={200} step={10} unit="mục" label={t("Mục mỗi dự án làm việc", "Items per working project")} disabled={busy === "save"} onChange={(v) => set({ workItemsLimit: v })} />
        </Row>
        <Row label={t("Nghỉ giữa hai việc", "Pause between jobs")} hint={t("Mỗi hồ sơ nghỉ khoảng này (±20%) trước việc kế tiếp.", "Each profile waits this long (±20%) before its next job.")}>
          <Segmented<number>
            label={t("Nghỉ giữa hai việc", "Pause between jobs")}
            value={[5, 10, 20, 40].includes(s.pacingSec) ? s.pacingSec : 10}
            onChange={(v) => set({ pacingSec: v })}
            options={[5, 10, 20, 40].map((v) => ({ value: v, label: t(`${v} giây`, `${v} seconds`) }))}
          />
        </Row>
        <Row label={t("Tự mở Chrome khi tới lượt", "Open Chrome automatically when needed")} hint={t("Tắt thì chỉ hồ sơ đang mở Chrome mới nhận việc.", "When off, only profiles with Chrome open receive jobs.")}>
          <Switch label={t("Tự mở Chrome khi tới lượt", "Open Chrome automatically when needed")} checked={s.autoStartChrome} onChange={(v) => set({ autoStartChrome: v })} />
        </Row>
        <Row label={t("Tắt Chrome sau khi xong việc", "Close Chrome after its work")} hint={t("Hồ sơ hết việc đang chạy và đang chờ thì app đóng Chrome của hồ sơ đó sau khoảng này cho nhẹ máy; có việc mới thì app tự mở lại. Không đóng khi anh đang xem màn hình hoặc đã lấy Chrome ra.", "When a profile has no running or waiting jobs, the app closes its Chrome after this time to free memory, and reopens it when new work arrives. It never closes while you are viewing the screen or have taken Chrome out.")}>
          <Segmented<number>
            label={t("Tắt Chrome sau khi xong việc", "Close Chrome after its work")}
            value={(CHROME_HOLD_OPTIONS as readonly number[]).includes(s.chromeHoldSec) ? s.chromeHoldSec : CHROME_HOLD_DEFAULT}
            onChange={(v) => set({ chromeHoldSec: v })}
            options={CHROME_HOLD_OPTIONS.map((v) => ({ value: v, label: v === 0 ? t("Giữ mở", "Keep open") : v < 60 ? t(`${v} giây`, `${v} seconds`) : t(`${v / 60} phút`, `${v / 60} min`) }))}
          />
        </Row>
        <Row label={t("Tắt Chrome để không", "Close unused Chrome")} hint={t("Chrome mở bằng tay mà không có việc và không ai xem trong khoảng này thì app đóng lại.", "A Chrome opened by hand with no work and nobody viewing it for this long is closed.")}>
          <Segmented<number>
            label={t("Tắt Chrome để không", "Close unused Chrome")}
            value={(CHROME_IDLE_OPTIONS as readonly number[]).includes(s.chromeIdleMin) ? s.chromeIdleMin : CHROME_IDLE_DEFAULT}
            onChange={(v) => set({ chromeIdleMin: v })}
            options={CHROME_IDLE_OPTIONS.map((v) => ({ value: v, label: v === 0 ? t("Không tự đóng", "Never") : t(`${v} phút`, `${v} min`) }))}
          />
        </Row>
        <Row label={t("Trong lúc Flow làm video", "While Flow generates video")} hint={s.waitMode === "full" ? t(WAIT_HINT.full.vi, WAIT_HINT.full.en) : `${t(WAIT_HINT[s.waitMode].vi, WAIT_HINT[s.waitMode].en)} ${t(lightScopeText())}`}>
          <Segmented<WaitMode>
            label={t("Trong lúc Flow làm video", "While Flow generates video")}
            value={s.waitMode}
            onChange={(v) => set({ waitMode: v })}
            options={[
              { value: "full", label: t("Giữ Flow mở", "Keep Flow open") },
              { value: "light", label: t("Chrome nghỉ nhẹ", "Light Chrome") },
              { value: "closed", label: t("Tắt Chrome", "Close Chrome") },
            ]}
          />
        </Row>
        <Row
          label={t("Tự đồng ý quyền dùng ảnh khi Flow hỏi", "Agree to Flow's image-rights question automatically")}
          hint={t(
            "Khi tải ảnh đầu vào lên, Flow có thể hỏi anh có quyền dùng ảnh đó không. Bật: app bấm đồng ý thay anh — chỉ dùng ảnh anh có quyền. Tắt: hồ sơ dừng chờ anh tự bấm.",
            "When an input image is uploaded, Flow may ask whether you have the rights to use it. On: the app agrees for you — only use images you have the rights to. Off: the profile waits for you to answer.",
          )}
        >
          <Switch label={t("Tự đồng ý quyền dùng ảnh khi Flow hỏi", "Agree to Flow's image-rights question automatically")} checked={s.agreeImageRights !== false} onChange={(v) => set({ agreeImageRights: v })} />
        </Row>
        <Row
          label={t("Xoá logo Gemini trong ảnh và video", "Remove the Gemini logo from images and videos")}
          hint={
            env.mode === "desktop" && !env.logoEngine
              ? t("Bản app này chưa có bộ xoá logo.", "This app build doesn't include the logo remover.")
              : t(
                  "Sau khi tải ảnh hoặc video về, app xoá logo ngay trên máy này (0 credit). Bản gốc luôn được giữ. Không thấy logo rõ thì giữ nguyên. Chỉ xoá logo nhìn thấy; dấu nhận diện AI ẩn của Google vẫn còn.",
                  "After an image or video downloads, the app removes the logo on this computer (0 credits). The original is always kept. If no clear logo is found, the file stays as is. Only the visible logo is removed; Google's hidden AI marker remains.",
                )
          }
        >
          <Switch label={t("Xoá logo Gemini trong ảnh và video", "Remove the Gemini logo from images and videos")} checked={s.removeLogo} disabled={busy === "save" || (env.mode === "desktop" && !env.logoEngine)} onChange={(v) => set({ removeLogo: v })} />
        </Row>
        <Row label={t("Thư mục kết quả", "Save folder")} hint={env.libraryDir ?? (env.platform.startsWith("darwin") ? t("Mặc định: Documents/Flow Studio", "Default: Documents/Flow Studio") : t("Mặc định: Tài liệu\\Flow Studio", "Default: Documents\\Flow Studio"))}>
          <div className="flex items-center gap-2">
            {api.pickLibraryDir && (
              <Button size="sm" variant="secondary" onClick={() => void run("libpick", async () => (await api.pickLibraryDir?.()) ?? null)}>
                {t("Đổi thư mục", "Change folder")}
              </Button>
            )}
            {api.openLibrary && (
              <Button size="sm" variant="ghost" onClick={() => void run("lib", () => api.openLibrary!())}>
                {t("Mở", "Open")}
              </Button>
            )}
          </div>
        </Row>
      </Section>
  );
}

function GeneralTab({ snap }: { snap: Snapshot }) {
  const t = useStudioText();
  const { api, run, set } = useSettingsSave();
  const locale = useStudioLocale();
  const setLocale = useSetStudioLocale();
  const s = snap.settings;
  const env = snap.env;
  const mac = env.platform.startsWith("darwin");
  return (
    <>
      <Section icon={<Info className="size-4" />} title={t("Ngôn ngữ", "Language")}>
        <Row label={t("Ngôn ngữ", "Language")} hint={t("Đổi ngôn ngữ giao diện app. Tên hồ sơ, câu lệnh và kết quả của anh giữ nguyên.", "Changes the app's interface language. Your profile names, prompts and results stay as they are.")}>
          <Segmented<"vi" | "en"> label={t("Ngôn ngữ", "Language")} value={locale} onChange={setLocale} options={[{ value: "vi", label: "Tiếng Việt" }, { value: "en", label: "English" }]} />
        </Row>
      </Section>
      <Section icon={<Gauge className="size-4" />} title={t("Hình xem trực tiếp", "Live previews")} desc={t("Ảnh chụp tab đang mở để xem nhiều hồ sơ cùng lúc. Chụp thưa giúp nhẹ máy.", "Snapshots of open tabs let you view multiple profiles at once. Less frequent updates reduce load.")}>
        <Row label={t("Cập nhật mỗi", "Update every")}>
          <Segmented<ThumbInterval>
            label={t("Tần suất cập nhật hình", "Preview update frequency")}
            value={s.thumbIntervalSec}
            onChange={(v) => set({ thumbIntervalSec: v })}
            options={[
              { value: 2, label: t("2 giây", "2 seconds") },
              { value: 5, label: t("5 giây", "5 seconds") },
              { value: 10, label: t("10 giây", "10 seconds") },
              { value: 0, label: t("Tắt", "Off") },
            ]}
          />
        </Row>
      </Section>

      <Section icon={<Sparkles className="size-4" />} title={t("Giao diện", "Appearance")} desc={t("Máy ảo/RDP không có card đồ hoạ nên chọn Nhẹ hoặc Phẳng cho mượt.", "For virtual machines or RDP without a graphics card, choose Light or Flat for smoother performance.")}>
        <Row label={t("Hiệu ứng kính", "Frosted glass")}>
          <Segmented<GlassMode>
            label={t("Hiệu ứng kính", "Frosted glass")}
            value={s.glass}
            onChange={(v) => set({ glass: v })}
            options={[
              { value: "full", label: t("Đầy đủ", "Full") },
              { value: "light", label: t("Nhẹ", "Light") },
              { value: "solid", label: t("Phẳng", "Flat") },
            ]}
          />
        </Row>
      </Section>

      <Section icon={<LockKeyhole className="size-4" />} title={t("Dữ liệu và an toàn", "Data and security")}>
        <ul className="flex flex-col gap-2 text-[13px] leading-relaxed text-ink-2">
          <li>{mac ? t("• Mật khẩu proxy được mã hoá bằng khoá bảo mật của macOS.", "• Proxy passwords are encrypted with macOS Keychain.") : t("• Mật khẩu proxy được mã hoá bằng khoá của Windows trên máy này.", "• Proxy passwords are encrypted using this computer's Windows key.")} {env.vault.available ? <Pill tone="ok">{t("Đang hoạt động", "Active")}</Pill> : <Pill tone="bad">{t("Không khả dụng — proxy có mật khẩu bị chặn", "Unavailable — password-protected proxies are blocked")}</Pill>}</li>
          <li>{t("• App không lưu mật khẩu hay mã 2FA Google; anh đăng nhập trực tiếp trong Chrome của từng hồ sơ.", "• Your Google passwords and 2FA codes are not stored. Sign in directly in each profile's Chrome.")}</li>
          <li>{t("• Cookie và lịch sử nằm trong thư mục riêng của từng hồ sơ. App không gửi chúng đi đâu; Chrome vẫn dùng cookie với Google như khi anh tự mở Chrome.", "• Cookies and history stay in each profile's own folder. The app never sends them anywhere; Chrome still uses them with Google, as when you open Chrome yourself.")}</li>
          <li>{t("• Proxy lỗi thì Chrome không mở hoặc không tải được trang — không bao giờ tự chuyển sang IP thật.", "• If a proxy fails, Chrome won't open or load pages — it never falls back to your real IP.")}</li>
        </ul>
        {(env.dataDir || api.openDataDir) && (
          <div className="mt-4 flex flex-wrap items-center gap-3 rounded-tile bg-canvas-deep/60 px-3.5 py-2.5">
            <FolderOpen className="size-4 text-ink-2" aria-hidden />
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink-2">{env.dataDir}</span>
            {api.openDataDir && (
              <Button size="sm" variant="secondary" onClick={() => void run("dir", () => api.openDataDir!())}>
                {t("Mở thư mục", "Open folder")}
              </Button>
            )}
          </div>
        )}
      </Section>
    </>
  );
}

function AboutTab({ snap, onOpenApi }: { snap: Snapshot; onOpenApi: () => void }) {
  const t = useStudioText();
  const env = snap.env;
  const description = env.platform.startsWith("darwin")
    ? t("Flow Studio quản lý nhiều tài khoản Google Flow trên máy Mac này, mỗi tài khoản một Chrome thật với proxy riêng.", "Flow Studio manages multiple Google Flow accounts on this Mac, each with real Chrome and its own proxy.")
    : t("Flow Studio quản lý nhiều tài khoản Google Flow trên máy Windows này, mỗi tài khoản một Chrome thật với proxy riêng.", "Flow Studio manages multiple Google Flow accounts on this Windows computer, each with real Chrome and its own proxy.");
  return (
    <>
    <MakerCard />
    <Section icon={<Info className="size-4" />} title={t("Giới thiệu", "About")} desc={description}>
      <Row label={t("Phiên bản", "Version")}>
        <span className="flex items-center gap-2 text-sm text-ink">
          <Cpu className="size-4 text-ink-3" aria-hidden />
          Flow Studio {env.version} · {env.mode === "demo" ? t("bản xem trước trên web (dữ liệu mẫu)", "web preview (sample data)") : env.platform}
        </span>
      </Row>
      <Row label={t("Tạo ảnh/video", "Generate images/videos")} hint={t("App bấm nút trên giao diện Flow như người dùng; giá Flow hiện được đọc lại ngay trước khi bấm tạo.", "The app uses Flow's interface just like you do, checking the current price right before generating.")}>
        <Pill tone="brand">{t("Qua giao diện Flow", "Through Flow's interface")}</Pill>
      </Row>
      <Row label={t("Cho AI agent", "For AI agents")} hint={t("REST + MCP chỉ trên máy này, khoá riêng từng ứng dụng, trần credit/ngày, nhật ký gọi.", "Local-only REST + MCP, separate keys for each app, daily credits caps, and call logs.")}>
        <Button size="sm" variant="secondary" icon={<Bot className="size-3.5" aria-hidden />} onClick={onOpenApi}>
          {t("Mở tab API & agent", "Open the API & agent tab")}
        </Button>
      </Row>
    </Section>
    </>
  );
}

function Section({ icon, title, desc, children }: { icon: ReactNode; title: string; desc?: string; children: ReactNode }) {
  const t = useStudioText();
  return (
    <section className="glass-card rounded-panel p-6">
      <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight text-ink">
        <span className="flex size-7 items-center justify-center rounded-full bg-brand-soft text-brand-ink" aria-hidden>
          {icon}
        </span>
        {title}
      </h2>
      {desc && <p className="mt-1 text-[13px] text-ink-2">{desc}</p>}
      <div className="mt-4 flex flex-col gap-4">{children}</div>
    </section>
  );
}

function Stepper({ value, min, max, step, unit, label, disabled, onChange }: { value: number; min: number; max: number; step: number; unit: string; label: string; disabled?: boolean; onChange: (v: number) => void }) {
  const t = useStudioText();
  return (
    <div className="inline-flex h-10 items-center rounded-full border border-line-strong bg-surface" role="group" aria-label={label}>
      <IconButton label={t("Giảm", "Decrease")} size="sm" variant="quiet" disabled={disabled || value <= min} onClick={() => onChange(Math.max(min, value - step))}>
        −
      </IconButton>
      <span className="tabular min-w-[110px] px-1 text-center text-sm font-semibold text-ink" aria-live="polite">
        {value > 0 || unit !== "không giới hạn" ? `${value.toLocaleString("vi-VN")} ${t(unit)}` : t(unit)}
      </span>
      <IconButton label={t("Tăng", "Increase")} size="sm" variant="quiet" disabled={disabled || value >= max} onClick={() => onChange(Math.min(max, value + step))}>
        +
      </IconButton>
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  const t = useStudioText();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <div className="min-w-0">
        <div className="text-sm font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 max-w-[440px] [overflow-wrap:anywhere] text-[12px] leading-snug text-ink-3">{hint}</div>}
      </div>
      {children}
    </div>
  );
}
