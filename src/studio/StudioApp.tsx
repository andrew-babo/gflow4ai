import { AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Profile, StudioApi } from "./api";
import { dismissToast, errorMessage, StudioProvider, toast, useApi, useSnapshot, useToasts } from "./context";
import { canDelete } from "./domain/profile";
import { BulkAddDialog } from "./screens/BulkAddDialog";
import { QueueScreen } from "./screens/QueueScreen";
import { isActiveJob } from "./domain/flow";
import { NavProvider, type Nav, type SettingsTabId } from "./nav";
import { CharactersScreen } from "./screens/characters/CharactersScreen";
import { LibraryScreen } from "./screens/library/LibraryScreen";
import { StudioScreen } from "./screens/studio/StudioScreen";
import { ProfileDialog } from "./screens/ProfileDialog";
import { ProfilesScreen } from "./screens/ProfilesScreen";
import { ScreensWall } from "./screens/ScreensWall";
import { SettingsScreen } from "./screens/SettingsScreen";
import { GuideScreen } from "./screens/GuideScreen";
import { NAV, Sidebar, type ScreenId } from "./screens/Sidebar";
import { Viewer } from "./screens/Viewer";
import { LogoMark } from "./ui/Logo";
import { UpdateNotice } from "./ui/UpdateNotice";
import { Button, cx, Dialog, IconButton, Spinner } from "./ui/primitives";
import { rememberLocale, storedLocale, StudioLocaleProvider, useStudioText, type StudioLocale } from "./ui/Locale";

/** `locale` forces the language (web preview ?lang=); the desktop app remembers the choice from Settings › General. */
export function StudioApp({ api, locale: forced }: { api: StudioApi; locale?: StudioLocale }) {
  const [locale, setLocaleState] = useState<StudioLocale>(() => forced ?? storedLocale());
  useEffect(() => {
    if (forced) setLocaleState(forced);
  }, [forced]);
  const setLocale = useCallback((l: StudioLocale) => {
    setLocaleState(l);
    rememberLocale(l);
  }, []);
  useEffect(() => {
    if (!forced) document.documentElement.lang = locale;
  }, [forced, locale]);
  return (
    <StudioLocaleProvider locale={locale} setLocale={setLocale}>
    <StudioProvider api={api}>
      <Shell />
    </StudioProvider>
    </StudioLocaleProvider>
  );
}

function Shell() {
  const t = useStudioText();
  const text=useStudioText();
  const api = useApi();
  const snap = useSnapshot();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [screen, setScreen] = useState<ScreenId>("studio");
  // Which Settings tab to show; `n` remounts Settings when a link asks for a tab again.
  const [settingsAt, setSettingsAt] = useState<{ tab: SettingsTabId; n: number }>({ tab: "general", n: 0 });
  // Which guide article a link asked for; `n` remounts the guide for the same article again.
  const [guideAt, setGuideAt] = useState<{ slug: string | undefined; n: number }>({ slug: undefined, n: 0 });
  const [collapsed, setCollapsed] = useState(false);
  const [dialog, setDialog] = useState<{ mode: "add" } | { mode: "edit"; id: string } | null>(null);
  const [deleting, setDeleting] = useState<Profile | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    api.load().catch((e) => setLoadError(errorMessage(e)));
  }, [api]);
  useEffect(load, [load]);

  // Auto-collapse the sidebar on narrow windows.
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1080px)");
    const apply = () => setCollapsed(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    if (snap) document.documentElement.dataset["glass"] = snap.settings.glass;
  }, [snap?.settings.glass]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const nav = NAV.find((n) => n.key === e.key);
      if (nav) {
        e.preventDefault();
        setScreen(nav.id);
      } else if (e.key.toLowerCase() === "n" && !dialog && screen === "profiles") {
        e.preventDefault();
        setDialog({ mode: "add" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialog, screen]);

  const nav: Nav = useMemo(
    () => ({
      screen,
      go: (s: ScreenId, tab?: SettingsTabId) => {
        setScreen(s);
        if (s === "settings") setSettingsAt({ tab: tab ?? "general", n: Date.now() });
        if (s === "guide") setGuideAt({ slug: undefined, n: Date.now() });
      },
      openGuide: (slug: string) => {
        setGuideAt({ slug, n: Date.now() });
        setScreen("guide");
      },
      viewProfile: (id: string) => {
        const p = api.getSnapshot()?.profiles.find((x) => x.id === id);
        if (p) focusProfile(p);
      },
    }),
    // focusProfile only uses setters and the live snapshot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [screen, api],
  );

  const focusProfile = (p: Profile) => {
    if (p.chrome.state === "running") {
      setViewing(p.id);
      return;
    }
    setScreen("profiles");
    setHighlight(p.id);
    requestAnimationFrame(() => document.getElementById(`profile-${p.id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
    setTimeout(() => setHighlight((h) => (h === p.id ? null : h)), 2200);
  };

  if (!snap) {
    return (
      <div className="studio-root relative flex h-screen w-full items-center justify-center overflow-hidden">
        <div className="studio-canvas-glow" aria-hidden />
        <div className="relative flex flex-col items-center gap-4 text-center">
          <LogoMark size={48} />
          {loadError ? (
            <>
              <p className="text-sm text-ink">{t("Chưa mở được dữ liệu:", "Couldn't open your data:")} {loadError}</p>
              <Button variant="secondary" onClick={load}>
                {t("Thử lại", "Retry")}
              </Button>
            </>
          ) : (
            <>
              <Spinner label={t("Đang mở Flow Studio", "Opening Flow Studio")} className="size-5" />
              <p className="text-sm text-ink-2" aria-hidden>
                {t("Đang mở Flow Studio…", "Opening Flow Studio…")}
              </p>
            </>
          )}
        </div>
      </div>
    );
  }

  const live = snap.profiles.filter((p) => p.chrome.state === "running");
  const viewed = viewing ? snap.profiles.find((p) => p.id === viewing) : null;
  const ring = live.length > 0 ? live : snap.profiles;
  const vi = viewed ? ring.findIndex((p) => p.id === viewed.id) : -1;
  const prevId = vi > 0 ? ring[vi - 1]?.id : undefined;
  const nextId = vi >= 0 ? ring[vi + 1]?.id : undefined;
  const editing = dialog?.mode === "edit" ? (snap.profiles.find((p) => p.id === dialog.id) ?? null) : null;

  return (
    <NavProvider value={nav}>
    <div className="studio-root relative flex h-screen w-full overflow-hidden">
      <div className="studio-canvas-glow" aria-hidden />
      {/* Windows app: frameless window — this strip lets the user drag it; the OS draws the window buttons on the right. */}
      {snap.env.mode === "desktop" && <UpdateNotice api={api} current={snap.env.version} />}
      {snap.env.mode === "desktop" && !snap.env.platform.startsWith("darwin") && <div className="drag fixed inset-x-0 top-0 z-[5] h-9" aria-hidden />}
      <Sidebar
        screen={screen}
        onNavigate={setScreen}
        profiles={snap.profiles}
        platform={snap.env.platform}
        activeJobs={snap.jobs.filter((j) => isActiveJob(j.status)).length}
        characters={snap.characters.length}
        collapsed={collapsed}
        onToggle={() => setCollapsed((c) => !c)}
        onPickProfile={focusProfile}
      />
      <main className={cx("relative z-10 flex min-w-0 flex-1 flex-col", screen === "studio" ? "overflow-hidden" : "scroll-area")} aria-live="off">
        {snap.env.mode === "demo" && (
          <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center">
            <span className="glass pointer-events-auto inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[12px] font-medium text-ink-2">
              <span className="size-1.5 rounded-full bg-warn" aria-hidden />
              {text(t("Dữ liệu mẫu · bản xem trước trên web, không mở Chrome hay Flow thật", "Sample data · web preview, no real Chrome or Flow"),'Sample data · web preview, no live Chrome or Flow')}
            </span>
          </div>
        )}
        <div className={cx(screen === "studio" ? "min-h-0 flex-1" : "")}>
          {screen === "studio" && <StudioScreen snap={snap} />}
          {screen === "queue" && <QueueScreen snap={snap} />}
          {screen === "library" && <LibraryScreen snap={snap} />}
          {screen === "characters" && <CharactersScreen snap={snap} />}
          {screen === "profiles" && (
            <ProfilesScreen
              snap={snap}
              highlight={highlight}
              onAdd={() => setDialog({ mode: "add" })}
              onBulkAdd={() => setBulkOpen(true)}
              onEdit={(p) => setDialog({ mode: "edit", id: p.id })}
              onDelete={(p) => setDeleting(p)}
              onView={(p) => setViewing(p.id)}
            />
          )}
          {screen === "screens" && <ScreensWall snap={snap} onView={(p) => setViewing(p.id)} />}
          {screen === "settings" && <SettingsScreen key={settingsAt.n} snap={snap} initialTab={settingsAt.tab} />}
          {screen === "guide" && <GuideScreen key={guideAt.n} initial={guideAt.slug} />}
        </div>
      </main>

      <ProfileDialog open={!!dialog} onClose={() => setDialog(null)} editing={editing} snap={snap} onCreated={(p) => focusProfile(p)} />
      <BulkAddDialog open={bulkOpen} onClose={() => setBulkOpen(false)} snap={snap} />
      <DeleteDialog profile={deleting} onClose={() => setDeleting(null)} />
      {viewed && (
        <Viewer
          profile={viewed}
          onClose={() => setViewing(null)}
          onPrev={prevId ? () => setViewing(prevId) : undefined}
          onNext={nextId ? () => setViewing(nextId) : undefined}
        />
      )}
      <Toaster />
    </div>
    </NavProvider>
  );
}

function DeleteDialog({ profile, onClose }: { profile: Profile | null; onClose: () => void }) {
  const t = useStudioText();
  const api = useApi();
  const [busy, setBusy] = useState(false);
  const blocked = profile ? !canDelete(profile.chrome.state) : false;
  return (
    <Dialog
      open={!!profile}
      onClose={onClose}
      title={t(`Xoá hồ sơ ${profile?.name ?? ""}?`, `Delete profile ${profile?.name ?? ""}?`)}
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} data-autofocus>
            {t("Giữ lại", "Keep")}
          </Button>
          <Button
            variant="danger"
            loading={busy}
            disabled={blocked}
            onClick={async () => {
              if (!profile) return;
              setBusy(true);
              try {
                await api.deleteProfile(profile.id);
                toast({ tone: "ok", title: t(`Đã xoá ${profile.name}`, `Deleted ${profile.name}`) });
                onClose();
              } catch (e) {
                toast({ tone: "bad", title: t("Chưa xoá được", "Couldn't delete"), body: errorMessage(e) });
              } finally {
                setBusy(false);
              }
            }}
          >
            {t("Xoá hồ sơ", "Delete profile")}
          </Button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-ink-2">
        {blocked
          ? t("Chrome của hồ sơ này đang mở. Đóng Chrome trước rồi mới xoá được.", "This profile's Chrome is open. Close Chrome first, then delete.")
          : t("Thư mục Chrome riêng của hồ sơ (cookie, phiên đăng nhập Google, lịch sử) sẽ bị xoá khỏi máy này. Tài khoản Google không bị ảnh hưởng.", "This profile's own Chrome folder (cookies, Google sign-in, history) will be removed from this PC. Your Google account itself is not affected.")}
      </p>
    </Dialog>
  );
}

function Toaster() {
  const t = useStudioText();
  const toasts = useToasts();
  return (
    <div className="pointer-events-none fixed bottom-5 right-5 z-[90] flex w-[360px] flex-col gap-2" aria-live="polite">
      {toasts.map((item) => (
        <div key={item.id} role={item.tone === "bad" ? "alert" : "status"} className="glass-strong pointer-events-auto flex animate-rise items-start gap-3 rounded-tile px-4 py-3">
          {item.tone === "ok" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden /> : item.tone === "bad" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-bad" aria-hidden /> : <Info className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />}
          <div className="min-w-0 flex-1">
            <p className="text-[13px] font-semibold text-ink">{item.title}</p>
            {item.body && <p className="mt-0.5 text-[13px] leading-snug text-ink-2">{item.body}</p>}
          </div>
          <IconButton label={t("Ẩn thông báo", "Dismiss notification")} size="xs" variant="quiet" onClick={() => dismissToast(item.id)}>
            <X className="size-3.5" />
          </IconButton>
        </div>
      ))}
    </div>
  );
}
