import { useStudioText } from "../ui/Locale";
import { ChevronDown, ListPlus, Plus, Power, Search, ShieldCheck, Play } from "lucide-react";
import { useMemo, useState } from "react";
import type { Profile, Snapshot } from "../api";
import { toast, useAction, useApi } from "../context";
import { canStart } from "../domain/profile";
import { AVATARS } from "../ui/Avatar";
import { primaryShortcutModifier } from "../ui/shortcuts";
import { Button, Menu, Segmented, TextInput } from "../ui/primitives";
import { ProfileCard } from "./ProfileCard";

type Filter = "all" | "live" | "signin" | "problem";

const matches = (p: Profile, f: Filter) =>
  f === "all" ||
  (f === "live" && (p.chrome.state === "running" || p.chrome.state === "starting")) ||
  (f === "signin" && p.session.state !== "signed_in") ||
  (f === "problem" && (p.chrome.state === "error" || (p.proxy?.lastCheck != null && !p.proxy.lastCheck.ok)));

export function ProfilesScreen({ snap, onAdd, onBulkAdd, onEdit, onDelete, onView, highlight }: { snap: Snapshot; onAdd: () => void; onBulkAdd: () => void; onEdit: (p: Profile) => void; onDelete: (p: Profile) => void; onView: (p: Profile) => void; highlight: string | null }) {
  const t = useStudioText();
  const modifier = primaryShortcutModifier(snap.env.platform);
  const api = useApi();
  const { busy, run } = useAction();
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const all = snap.profiles;
  const live = all.filter((p) => p.chrome.state === "running").length;

  const list = useMemo(() => {
    const needle = q.trim().toLocaleLowerCase("vi");
    return all.filter((p) => matches(p, filter) && (!needle || p.name.toLocaleLowerCase("vi").includes(needle) || p.note.toLocaleLowerCase("vi").includes(needle)));
  }, [all, filter, q]);

  const startAll = () =>
    run("bulk", async () => {
      const room = Math.max(0, snap.settings.maxRunning - all.filter((p) => p.chrome.state === "running" || p.chrome.state === "starting").length);
      const targets = all.filter((p) => canStart(p.chrome.state) && p.chrome.state !== "error").slice(0, room);
      if (!targets.length) {
        toast({ tone: "info", title: room ? t("Không còn hồ sơ nào đang tắt", "No closed profiles left to open") : t(`Đã đạt giới hạn ${snap.settings.maxRunning} Chrome cùng lúc`, `Reached the limit of ${snap.settings.maxRunning} Chrome at once`) });
        return;
      }
      // Sequential with a small gap: launching many Chrome at once spikes CPU/RAM on a 4-vCPU machine.
      let failed = 0;
      for (const p of targets) await api.startChrome(p.id).catch(() => void failed++);
      const opened = targets.length - failed;
      toast(
        failed
          ? { tone: opened ? "info" : "bad", title: t(`Đã mở ${opened}/${targets.length} Chrome · ${failed} chưa mở được`, `Opened ${opened} of ${targets.length} Chrome · ${failed} failed`), body: t("Xem thẻ có trạng thái lỗi để biết lý do.", "See the cards marked with an error for the reason.") }
          : { tone: "ok", title: t(`Đã mở ${opened} Chrome`, `Opened ${opened} Chrome`) },
        failed ? 8000 : undefined,
      );
    });
  const stopAll = () => run("bulk", async () => Promise.all(all.filter((p) => p.chrome.state === "running").map((p) => api.stopChrome(p.id))), t("Đã đóng mọi Chrome", "Closed every Chrome"));
  const checkAll = () =>
    run("bulk", async () => {
      const withProxy = all.filter((p) => p.proxy);
      const results = await Promise.all(withProxy.map((p) => api.checkProxy({ profileId: p.id }).catch(() => null)));
      const bad = results.filter((r) => !r?.ok).length;
      toast({ tone: bad ? "bad" : "ok", title: bad ? t(`${bad}/${withProxy.length} proxy đang lỗi`, `${bad} of ${withProxy.length} proxies failing`) : t(`${withProxy.length} proxy đều ổn`, `All ${withProxy.length} proxies OK`) });
    });

  const counts: Record<Filter, number> = { all: all.length, live: all.filter((p) => matches(p, "live")).length, signin: all.filter((p) => matches(p, "signin")).length, problem: all.filter((p) => matches(p, "problem")).length };

  return (
    <div className="mx-auto flex w-full max-w-[1480px] flex-col gap-6 px-8 pb-12 pt-10">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[32px] font-semibold leading-tight tracking-tight text-ink">{t("Hồ sơ", "Profiles")}</h1>
          <p className="mt-1 text-sm text-ink-2">
            {all.length} {t("hồ sơ ·", "profiles ·")} {live} {t("đang mở Chrome · mỗi hồ sơ một proxy riêng", "with Chrome open · each profile has its own proxy")}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Menu
            label={t("Thao tác hàng loạt", "Bulk actions")}
            trigger={(triggerProps) => (
              <Button variant="secondary" loading={busy === "bulk"} icon={<ChevronDown className="size-4" />} {...triggerProps}>
                {t("Hàng loạt", "Bulk")}
              </Button>
            )}
            items={[
              { label: t("Thêm nhiều hồ sơ từ danh sách proxy", "Add many profiles from a proxy list"), icon: <ListPlus className="size-4" />, onSelect: onBulkAdd },
              { label: t(`Mở các hồ sơ đang tắt (tối đa ${snap.settings.maxRunning})`, `Open closed profiles (up to ${snap.settings.maxRunning})`), icon: <Play className="size-4" />, onSelect: () => void startAll() },
              { label: t("Đóng mọi Chrome", "Close every Chrome"), icon: <Power className="size-4" />, onSelect: () => void stopAll(), disabled: live === 0 },
              { label: t("Kiểm mọi proxy", "Check every proxy"), icon: <ShieldCheck className="size-4" />, onSelect: () => void checkAll() },
            ]}
          />
          <Button variant="primary" icon={<Plus className="size-4" />} onClick={onAdd} aria-keyshortcuts={`${modifier.aria}+N`} title={`${modifier.label}N`}>
            {t("Thêm hồ sơ", "Add profile")}
          </Button>
        </div>
      </header>

      {all.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Segmented
            label={t("Lọc hồ sơ", "Filter profiles")}
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: t("Tất cả", "All"), count: counts.all },
              { value: "live", label: t("Đang mở", "Open"), count: counts.live },
              { value: "signin", label: t("Cần đăng nhập", "Needs sign-in"), count: counts.signin },
              { value: "problem", label: t("Có lỗi", "Has errors"), count: counts.problem },
            ]}
          />
          <label className="relative w-full max-w-[300px]">
            <span className="sr-only">{t("Tìm hồ sơ", "Search profiles")}</span>
            <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden />
            <TextInput value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Tìm theo tên hoặc ghi chú", "Search by name or note")} className="h-10 rounded-full pl-10" />
          </label>
        </div>
      )}

      {all.length === 0 ? (
        <EmptyProfiles onAdd={onAdd} onBulkAdd={onBulkAdd} />
      ) : list.length === 0 ? (
        <div className="glass-card rounded-panel px-6 py-14 text-center">
          <p className="text-base font-medium text-ink">{t("Không có hồ sơ khớp", "No matching profiles")}</p>
          <p className="mt-1 text-sm text-ink-2">{t("Thử bộ lọc khác hoặc xoá ô tìm kiếm.", "Try a different filter or clear the search box.")}</p>
          <Button className="mt-4" size="sm" variant="secondary" onClick={() => (setFilter("all"), setQ(""))}>
            {t("Xem tất cả", "Show all")}
          </Button>
        </div>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(360px,1fr))] gap-5">
          {list.map((p) => (
            <ProfileCard key={p.id} profile={p} highlighted={highlight === p.id} onView={() => onView(p)} onEdit={() => onEdit(p)} onDelete={() => onDelete(p)} />
          ))}
        </div>
      )}
    </div>
  );
}

function EmptyProfiles({ onAdd, onBulkAdd }: { onAdd: () => void; onBulkAdd: () => void }) {
  const t = useStudioText();
  return (
    <div className="glass-card flex flex-col items-center rounded-panel px-6 py-16 text-center">
      <div className="flex -space-x-3">
        {AVATARS.slice(0, 5).map((a, i) => (
          <span key={a.name} className="flex size-16 animate-breathe items-center justify-center rounded-full ring-4 ring-surface" style={{ background: a.tint, animationDelay: `${i * 0.25}s` }}>
            <img src={a.src} alt="" className="size-14 object-contain" />
          </span>
        ))}
      </div>
      <h2 className="mt-6 text-xl font-semibold tracking-tight text-ink">{t("Thêm hồ sơ Google đầu tiên", "Add your first Google profile")}</h2>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-ink-2">
        {t("Mỗi hồ sơ là một Chrome riêng với proxy riêng. Anh tự đăng nhập Google lần đầu trong cửa sổ đó — app không lưu mật khẩu Google.", "Each profile is its own Chrome with its own proxy. You sign in to Google yourself the first time, in that window — the app never stores your Google password.")}
      </p>
      <div className="mt-6 flex flex-wrap justify-center gap-2">
        <Button variant="primary" icon={<Plus className="size-4" />} onClick={onAdd}>
          {t("Thêm hồ sơ", "Add profile")}
        </Button>
        <Button variant="secondary" icon={<ListPlus className="size-4" />} onClick={onBulkAdd}>
          {t("Thêm nhiều từ danh sách proxy", "Add many from a proxy list")}
        </Button>
      </div>
    </div>
  );
}
