import { ArrowUp, Check, ChevronDown, Clapperboard, Film, ImageIcon, ImagePlus, Layers, ListPlus, Lock, Plus, Type, UserRound, Users, Video, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { CharacterView, Snapshot } from "../../api";
import { errorMessage, toast, useApi } from "../../context";
import { fold, voiceLabel } from "../../domain/character";
import {
  contextLabel,
  creditLabel,
  insertMention,
  mentionQuery,
  onCharacterPicked,
  planComposer,
  readyForJobs,
  type ComposerAsset,
  type ComposerPrefs,
  type VideoWay,
} from "../../domain/composer";
import { aspectsFor, checkEditVideo, isOmni, modelById, modelsFor, OMNI_MAX_INGREDIENTS, PRICES_OBSERVED, unitPrice, type Aspect, type Duration, type FlowModelId, type OutputCount, type Resolution } from "../../domain/flow";
import { useNav } from "../../nav";
import { Avatar } from "../../ui/Avatar";
import { Button, Chip, cx, Dialog, IconButton, Popover, Segmented } from "../../ui/primitives";
import { composer, useComposer } from "./composerStore";
import { useStudioText } from '../../ui/Locale';
import { primaryShortcutModifier } from "../../ui/shortcuts";

const WAYS: { value: VideoWay; label: { vi: string; en: string }; icon: ReactNode }[] = [
  { value: "text", label: { vi: "Từ chữ", en: "From text" }, icon: <Type className="size-3.5" aria-hidden /> },
  { value: "frames", label: { vi: "Khung hình", en: "Frames" }, icon: <Clapperboard className="size-3.5" aria-hidden /> },
  { value: "ingredients", label: { vi: "Thành phần", en: "Ingredients" }, icon: <Layers className="size-3.5" aria-hidden /> },
];

type Open = null | "options" | "profiles" | "attach" | "kind";

export function Composer({ snap, onSent }: { snap: Snapshot; onSent: () => void }) {
  const t = useStudioText();
  const text=useStudioText();
  const api = useApi();
  const nav = useNav();
  const modifier = primaryShortcutModifier(snap.env.platform);
  const { prefs, draft, focusTick } = useComposer();
  const ta = useRef<HTMLTextAreaElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const reasonId = useId();
  const [open, setOpen] = useState<Open>(null);
  const [sending, setSending] = useState(false);
  const lock = useRef<{ key: string; until: number } | null>(null);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [mi, setMi] = useState(0);
  const [askDrop, setAskDrop] = useState<{ prevText: string } | null>(null);
  const [picking, setPicking] = useState<string | null>(null);

  useEffect(() => composer.load(), []);
  useEffect(() => {
    if (focusTick) ta.current?.focus();
  }, [focusTick]);

  const plan = useMemo(
    () => planComposer({ prefs, draft, profiles: snap.profiles, characters: snap.characters, jobCreditCap: snap.settings.jobCreditCap }),
    [prefs, draft, snap.profiles, snap.characters, snap.settings.jobCreditCap],
  );
  const ctx = draft.context;
  const kindLocked = !!ctx;
  const videoKind = prefs.kind === "video";
  const model = modelById(plan.model)!;
  const showWay = videoKind && !ctx && !draft.editVideo;
  const multi = prefs.multi && !ctx && !draft.editVideo;

  const matches = useMemo(() => {
    if (!mention) return [];
    const q = fold(mention.query.trim());
    const list = snap.characters.filter((c) => !q || fold(c.name).split(/\s+/).some((w) => w.startsWith(q)) || fold(c.name).startsWith(q));
    return list.slice(0, 8);
  }, [mention, snap.characters]);

  const updateMention = (text: string, caret: number) => {
    const m = mentionQuery(text, caret);
    setMention(m);
    setMi(0);
  };

  const pickCharacter = (c: CharacterView) => {
    if (!mention) return;
    const prevText = draft.text;
    const r = insertMention(draft.text, mention, c.name);
    composer.setDraft({ text: r.text });
    setMention(null);
    requestAnimationFrame(() => {
      ta.current?.focus();
      ta.current?.setSelectionRange(r.caret, r.caret);
    });
    const next = onCharacterPicked(prefs, draft);
    if (next.askDropFrames) setAskDrop({ prevText });
    else if (next.prefs !== prefs) composer.setPrefs(next.prefs);
  };

  const send = async () => {
    const submit = plan.submit;
    // A second press of the same request within 1 s is ignored (AC-STU-03); a different prompt sends at once.
    const key = submit ? JSON.stringify(submit) : "";
    if (!submit || sending || (lock.current?.key === key && Date.now() < lock.current.until)) return;
    lock.current = { key, until: Date.now() + 1000 };
    setSending(true);
    try {
      if (submit.kind === "followUp") await api.followUpOutput(submit.jobId, submit.index, { kind: submit.followUp, prompt: submit.prompt });
      else {
        const added = await api.addJobs({ base: submit.base, prompts: submit.prompts, profileIds: submit.profileIds, distribute: submit.distribute, origin: multi ? "batch" : "studio" });
        if (added.length > 1) toast({ tone: "ok", title: t(`Đã thêm ${added.length} việc vào hàng chờ`, `Added ${added.length} jobs to the Queue`) });
      }
      composer.setDraft({ text: "", context: null, editVideo: null });
      onSent();
    } catch (e) {
      toast({ tone: "bad", title: t("Chưa gửi được", "Couldn't send"), body: t(errorMessage(e)) }, 6000);
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && matches.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setMi((i) => (i + (e.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pickCharacter(matches[mi]!);
        return;
      }
    }
    if (mention && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setMention(null);
      return;
    }
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    const sendKey = multi ? e.ctrlKey || e.metaKey : !e.shiftKey;
    if (sendKey) {
      e.preventDefault();
      void send();
    }
  };

  const pick = async (what: "start" | "end" | "ref" | "video") => {
    setOpen(null);
    setPicking(what);
    try {
      if (what === "video") {
        const v = await api.pickEditVideo();
        if (!v) return;
        composer.setPrefs({ kind: "video" });
        composer.setDraft({ editVideo: { token: v.token, name: v.name, url: v.url, bytes: v.bytes, durationMs: v.durationMs, rights: v.rightsConfirmed }, context: null });
        return;
      }
      const got = await api.pickImages({ multiple: what === "ref" });
      if (!got.length) return;
      const assets: ComposerAsset[] = got.map((g) => ({ token: g.token, name: g.name, url: g.url }));
      if (what === "start") {
        composer.setPrefs({ kind: "video", way: "frames" });
        composer.setDraft({ start: assets[0]!, context: null, editVideo: null });
      } else if (what === "end") {
        composer.setPrefs({ kind: "video", way: "frames" });
        composer.setDraft({ end: assets[0]!, context: null, editVideo: null });
      } else {
        if (prefs.kind === "video") composer.setPrefs({ way: "ingredients" });
        const refs = [...draft.refs, ...assets.filter((a) => !draft.refs.some((r) => r.token === a.token))].slice(0, OMNI_MAX_INGREDIENTS);
        composer.setDraft({ refs, context: null, editVideo: null });
      }
    } catch (e) {
      toast({ tone: "bad", title: what === "video" ? t("Chưa chọn được video", "Couldn't select video") : t("Chưa chọn được ảnh", "Couldn't select image"), body: t(errorMessage(e)) }, 6000);
    } finally {
      setPicking(null);
      ta.current?.focus();
    }
  };

  const confirmRights = async (checked: boolean) => {
    const v = draft.editVideo;
    if (!v) return;
    if (!checked) return composer.setDraft({ editVideo: { ...v, rights: false } });
    try {
      await api.confirmAssetRights(v.token);
      composer.setDraft({ editVideo: { ...v, rights: true } });
    } catch (e) {
      toast({ tone: "bad", title: t("Chưa ghi nhận được", "Couldn't save confirmation"), body: t(errorMessage(e)) }, 6000);
    }
  };

  const profileLabel = (() => {
    if (ctx) return t("Hồ sơ đã tạo video", "Profile that created the video");
    if (prefs.profiles === "auto") return t("Tự chọn hồ sơ", "Choose profiles automatically");
    const picked = snap.profiles.filter((p) => (prefs.profiles as string[]).includes(p.id));
    if (picked.length === 1) return picked[0]!.name;
    return t(`${picked.length} hồ sơ`, `${picked.length} profiles`);
  })();
  const showReason = !!plan.reason && (draft.text.trim().length > 0 || !!ctx || !!draft.editVideo || !!draft.start || draft.refs.length > 0);
  const frames = plan.mode === "video_frames" || (videoKind && prefs.way === "frames" && !ctx && !draft.editVideo);
  const refsShown = !ctx && !draft.editVideo && (prefs.kind === "image" || prefs.way === "ingredients") && (draft.refs.length > 0 || prefs.way === "ingredients");
  const mentioned = plan.characters.map((id) => snap.characters.find((c) => c.id === id)).filter((c): c is CharacterView => !!c);

  return (
    <section aria-label={t("Ô soạn", "Composer")} className="glass-strong relative flex flex-col gap-3 rounded-panel px-4 pb-3 pt-3.5">
      {ctx && (
        <div className="flex items-center gap-2">
          <span className="inline-flex min-w-0 items-center gap-2 rounded-full bg-brand-soft py-1 pl-1 pr-1.5 text-[13px] font-medium text-brand-ink">
            {ctx.poster ? <img src={ctx.poster} alt="" className="size-6 rounded-full object-cover" /> : <Film className="ml-1.5 size-4" aria-hidden />}
            <span className="truncate">
              {ctx.kind === "extend" ? t("Kéo dài", "Extend") : t("Sửa video", "Edit video")} {t("· Tiếp từ:", "· Continuing from:")} {contextLabel(ctx.sourcePrompt)}
            </span>
            <IconButton label={t("Bỏ video gốc, về thiết lập trước", "Remove source video and restore previous settings")} size="xs" variant="quiet" onClick={() => composer.setContext(null)}>
              <X className="size-3.5" />
            </IconButton>
          </span>
        </div>
      )}

      <div className="relative">
        <textarea
          ref={ta}
          value={draft.text}
          rows={multi ? 4 : 2}
          aria-label={multi ? t("Câu lệnh, mỗi dòng một câu", "Prompts, one per line") : t("Câu lệnh", "Prompt")}
          aria-describedby={plan.reason ? reasonId : undefined}
          placeholder={
            ctx
              ? ctx.kind === "extend"
                ? t("Điều gì xảy ra tiếp theo trong 4 giây kế…", "What happens in the next 4 seconds…")
                : t("Mô tả cách sửa video (đổi nền, thêm mưa, đổi màu áo…)", "Describe your edits (change the background, add rain, change clothing color…)")
              : draft.editVideo
                ? t("Mô tả cách sửa video này…", "Describe how to edit this video…")
                : multi
                  ? t("Mỗi dòng một câu lệnh — dòng bắt đầu bằng # là ghi chú", "One prompt per line — lines starting with # are comments")
                  : text('Mô tả cảnh muốn tạo… gõ @ để gắn nhân vật','Describe your scene… type @ to add a character')
          }
          onChange={(e) => {
            composer.setDraft({ text: e.target.value });
            updateMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => updateMention(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
          onBlur={() => setTimeout(() => setMention(null), 150)}
          onKeyDown={onKeyDown}
          className={cx("scroll-area block w-full resize-none bg-transparent px-1 text-[15px] leading-relaxed text-ink outline-none placeholder:text-ink-3", multi ? "max-h-56 min-h-24" : "max-h-48 min-h-12")}
          style={{ fieldSizing: "content" } as CSSProperties}
        />
        {mention && (
          <MentionList
            items={matches}
            active={mi}
            query={mention.query}
            onPick={pickCharacter}
            onCreate={() => {
              setMention(null);
              nav.go("characters");
            }}
          />
        )}
      </div>

      {(frames || refsShown || draft.editVideo || mentioned.length > 0) && (
        <div className="flex flex-wrap items-start gap-3 px-1">
          {frames && (
            <>
              <Slot label={t("Khung đầu", "First frame")} required asset={draft.start} busy={picking === "start"} onPick={() => void pick("start")} onClear={() => composer.setDraft({ start: null })} />
              <Slot label={t("Khung cuối", "Last frame")} asset={draft.end} busy={picking === "end"} onPick={() => void pick("end")} onClear={() => composer.setDraft({ end: null })} />
            </>
          )}
          {refsShown && (
            <>
              {draft.refs.map((r) => (
                <Slot key={r.token} label={prefs.kind === "image" ? t("Tham chiếu", "References") : t("Thành phần", "Ingredients")} asset={r} onPick={() => {}} onClear={() => composer.setDraft({ refs: draft.refs.filter((x) => x.token !== r.token) })} />
              ))}
              {draft.refs.length < OMNI_MAX_INGREDIENTS && <Slot label={prefs.kind === "image" ? t("Thêm tham chiếu", "Add references") : t("Thêm thành phần", "Add ingredients")} add asset={null} busy={picking === "ref"} onPick={() => void pick("ref")} />}
            </>
          )}
          {draft.editVideo && <EditVideoCard onClear={() => composer.setDraft({ editVideo: null })} onRights={(v) => void confirmRights(v)} />}
          {mentioned.map((c) => (
            <span key={c.id} className="inline-flex h-9 items-center gap-2 self-end rounded-full bg-spark-2/12 py-1 pl-1 pr-3 text-[13px] font-medium text-ink" title={t(`Nhân vật · ${t(voiceLabel(c.voice))}`, `Character · ${t(voiceLabel(c.voice))}`)}>
              <img src={c.portrait.url} alt="" className="size-7 rounded-full object-cover" />@{c.name}
            </span>
          ))}
        </div>
      )}

      {showReason && (
        <p id={reasonId} className="px-1 text-[13px] font-medium text-warn-ink" role="status">
          {t(plan.reason ?? "")}
        </p>
      )}
      {!showReason && plan.reason && (
        <span id={reasonId} className="sr-only">
          {t(plan.reason ?? "")}
        </span>
      )}
      {!plan.reason && plan.note && <p className="px-1 text-[12px] text-ink-2">{t(plan.note)}</p>}

      <div ref={row} className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-3 sm:flex">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
        <div className="relative">
          <IconButton label={t("Đính kèm ảnh hoặc video", "Attach image or video")} size="sm" variant="secondary" aria-haspopup="dialog" aria-expanded={open === "attach"} disabled={kindLocked} onClick={() => setOpen(open === "attach" ? null : "attach")}>
            <Plus className="size-4" />
          </IconButton>
        </div>
        <Chip aria-haspopup="dialog" aria-expanded={open === "kind"} disabled={kindLocked} onClick={() => setOpen(open === "kind" ? null : "kind")}>
          {videoKind ? <Video className="size-4" aria-hidden /> : <ImageIcon className="size-4" aria-hidden />}
          {videoKind ? "Video" : text('Ảnh','Image')}
          <ChevronDown className="size-3.5 text-ink-3" aria-hidden />
        </Chip>
        <Chip aria-haspopup="dialog" aria-expanded={open === "options"} disabled={plan.modelLocked} onClick={() => setOpen(open === "options" ? null : "options")} title={plan.modelLocked ? t("Flow cố định model cho việc này", "Flow sets the model for this job") : t("Model và thiết lập", "Model and settings")} className="min-w-0 max-w-[220px]">
          {plan.modelLocked && <Lock className="size-3.5 shrink-0" aria-hidden />}
          <span className="truncate">{model.label}</span>
          {!plan.modelLocked && <ChevronDown className="size-3.5 shrink-0 text-ink-3" aria-hidden />}
        </Chip>
        <IconButton label={t(`Hồ sơ chạy: ${profileLabel}`, `Profiles: ${profileLabel}`)} size="sm" variant={prefs.profiles === "auto" ? "quiet" : "secondary"} aria-haspopup="dialog" aria-expanded={open === "profiles"} disabled={!!ctx} onClick={() => setOpen(open === "profiles" ? null : "profiles")}>
          <Users className="size-4" aria-hidden />
        </IconButton>
        {!ctx && !draft.editVideo && (
          <IconButton label={t("Nhiều câu lệnh", "Multiple prompts")} size="sm" variant={prefs.multi ? "primary" : "quiet"} aria-pressed={prefs.multi} onClick={() => composer.setPrefs({ multi: !prefs.multi })}>
            <ListPlus className="size-4" aria-hidden />
          </IconButton>
        )}

        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
          {multi && plan.prompts.length > 0 && <span className="tabular text-[13px] text-ink-2">{plan.prompts.length} {t("câu lệnh", "prompts")}</span>}
          <span className="tabular text-[14px] font-medium text-ink-2" title={plan.jobCount > 1 ? t(`${plan.perJob} credit mỗi việc × ${plan.jobCount} việc`, `${plan.perJob} credits per job × ${plan.jobCount} jobs`) : t(`Giá Flow quan sát ${PRICES_OBSERVED}`, `Observed Flow prices ${t(PRICES_OBSERVED)}`)}>
            {t(creditLabel(plan.total))}
          </span>
          <IconButton
            label={plan.reason ? t(`Gửi — ${t(plan.reason ?? "")}`, `Send — ${t(plan.reason ?? "")}`) : multi ? t(`Gửi (${modifier.label}Enter)`, `Send (${modifier.label}Enter)`) : t("Gửi (Enter)", "Send (Enter)")}
            variant="primary"
            onClick={() => void send()}
            disabled={!plan.submit || sending}
            title={plan.reason ? t(plan.reason) : (multi ? t(`Gửi (${modifier.label}Enter)`, `Send (${modifier.label}Enter)`) : t("Gửi (Enter)", "Send (Enter)"))}
            aria-busy={sending || undefined}
            className="size-11 transition-transform active:scale-95 disabled:opacity-35"
          >
            <ArrowUp className={cx("size-5", sending && "animate-pulse")} aria-hidden />
          </IconButton>
        </div>

        <Popover open={open === "attach"} onClose={() => setOpen(null)} anchor={row} label={t("Đính kèm", "Attach")} placement="top-start" className="w-72 p-2">
          <AttachItem icon={<ImagePlus className="size-4" />} label={t("Ảnh khung đầu", "First frame image")} hint={t("Video bắt đầu từ ảnh này", "Your video starts with this image")} onClick={() => void pick("start")} disabled={prefs.kind === "image"} />
          <AttachItem icon={<ImagePlus className="size-4" />} label={t("Ảnh khung cuối", "Last frame image")} hint={t("Tuỳ chọn, cần khung đầu", "Optional, requires a first frame")} onClick={() => void pick("end")} disabled={prefs.kind === "image"} />
          <AttachItem icon={<Layers className="size-4" />} label={prefs.kind === "image" ? t("Ảnh tham chiếu", "Reference images") : t("Ảnh thành phần", "Ingredient images")} hint={prefs.kind === "image" ? t("Tối đa 3 (gồm nhân vật)", "Up to 3 (including characters)") : t("Omni tới 6, Veo Lite/Fast tới 3", "Omni up to 6, Veo Lite/Fast up to 3")} onClick={() => void pick("ref")} />
          <AttachItem icon={<Film className="size-4" />} label={t("Video để sửa", "Video to edit")} hint={t("MP4/MOV/AVI/WMV ≤ 1 GB, ≤ 60 giây", "MP4/MOV/AVI/WMV ≤ 1 GB, ≤ 60 seconds")} onClick={() => void pick("video")} />
          <AttachItem icon={<UserRound className="size-4" />} label={t("Nhân vật", "Characters")} hint={t("Gõ @ trong câu lệnh", "Type @ in your prompt")} onClick={() => { setOpen(null); composer.setDraft({ text: `${draft.text}${draft.text && !/\s$/.test(draft.text) ? " " : ""}@` }); requestAnimationFrame(() => { const el = ta.current; if (!el) return; el.focus(); el.setSelectionRange(el.value.length, el.value.length); updateMention(el.value, el.value.length); }); }} />
        </Popover>
        <Popover open={open === "kind"} onClose={() => setOpen(null)} anchor={row} label={t("Loại cần tạo", "Output type")} placement="top-start" className="w-60 p-2">
          {(["video", "image"] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="menuitemradio"
              aria-checked={prefs.kind === k}
              onClick={() => {
                composer.setPrefs({ kind: k });
                if (k === "image") composer.setDraft({ editVideo: null, start: null, end: null });
                setOpen(null);
              }}
              className="flex h-11 w-full items-center gap-3 rounded-[12px] px-3 text-left text-sm font-medium text-ink hover:bg-ink/5"
            >
              {k === "video" ? <Video className="size-4" aria-hidden /> : <ImageIcon className="size-4" aria-hidden />}
              <span className="flex-1">{k === "video" ? "Video" : t("Ảnh", "Image")}</span>
              <span className="text-[12px] font-normal text-ink-3">{k === "video" ? "Omni, Veo" : "Nano Banana · 0 credit"}</span>
              {prefs.kind === k && <Check className="size-4" aria-hidden />}
            </button>
          ))}
        </Popover>
        <Popover open={open === "profiles"} onClose={() => setOpen(null)} anchor={row} label={t("Hồ sơ chạy", "Profiles to use")} placement="top-end" className="w-[360px] p-3">
          <ProfilesPanel snap={snap} prefs={prefs} multi={multi} />
        </Popover>
      </div>

      <Dialog
        open={open === "options"}
        onClose={() => setOpen(null)}
        title={t("Model và thiết lập", "Model and settings")}
        width={840}
        footer={<Button variant="primary" onClick={() => setOpen(null)}>Xong</Button>}
      >
        <OptionsPanel prefs={prefs} showWay={showWay} showCount={!draft.editVideo} perUnit={plan.perJob / Math.max(1, plan.mode === "video_edit" ? 1 : prefs.count)} total={plan.total} jobCount={plan.jobCount} />
      </Dialog>

      <Dialog
        open={!!askDrop}
        onClose={() => {
          composer.setDraft({ text: askDrop?.prevText ?? draft.text });
          setAskDrop(null);
        }}
        title={t("Bỏ khung hình để dùng nhân vật?", "Remove frames to use characters?")}
        width={460}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                composer.setDraft({ text: askDrop?.prevText ?? draft.text });
                setAskDrop(null);
              }}
            >
              {t("Giữ khung hình", "Keep frames")}
            </Button>
            <Button
              variant="primary"
              data-autofocus
              onClick={() => {
                composer.setDraft({ start: null, end: null });
                composer.setPrefs({ way: "ingredients" });
                setAskDrop(null);
              }}
            >
              {t("Bỏ khung hình", "Remove frames")}
            </Button>
          </>
        }
      >
        <p className="text-sm leading-relaxed text-ink-2">{t("Flow chỉ gắn nhân vật ở chế độ Thành phần. Bỏ khung đầu/khung cuối thì video chuyển sang Thành phần với nhân vật này.", "Flow only supports characters in Ingredients mode. Removing the first/last frames switches your video to Ingredients with this character.")}</p>
      </Dialog>
    </section>
  );
}

function AttachItem({ icon, label, hint, onClick, disabled }: { icon: ReactNode; label: string; hint: string; onClick: () => void; disabled?: boolean }) {
  const t = useStudioText();
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="flex w-full items-center gap-3 rounded-[12px] px-3 py-2 text-left hover:bg-ink/5 disabled:cursor-not-allowed disabled:opacity-40">
      <span className="flex size-8 items-center justify-center rounded-full bg-ink/5 text-ink" aria-hidden>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-ink">{label}</span>
        <span className="block text-[12px] text-ink-3">{hint}</span>
      </span>
    </button>
  );
}

function MentionList({ items, active, query, onPick, onCreate }: { items: CharacterView[]; active: number; query: string; onPick: (c: CharacterView) => void; onCreate: () => void }) {
  const t = useStudioText();
  return (
    <div role="listbox" aria-label={t("Nhân vật", "Characters")} className="glass-pop absolute bottom-full left-0 z-50 mb-2 w-80 animate-rise rounded-tile p-1.5">
      {items.length === 0 ? (
        <div className="flex flex-col gap-2 px-3 py-2.5">
          <p className="text-[13px] text-ink-2">{query ? t(`Chưa có nhân vật “${query}”.`, `No character named “${query}” yet.`) : t("Chưa có nhân vật nào.", "No characters yet.")}</p>
          <Button size="sm" variant="secondary" icon={<Plus className="size-3.5" aria-hidden />} onMouseDown={(e) => e.preventDefault()} onClick={onCreate}>
            {t("Tạo nhân vật", "Create character")}
          </Button>
        </div>
      ) : (
        items.map((c, i) => (
          <button
            key={c.id}
            type="button"
            role="option"
            aria-selected={i === active}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onPick(c)}
            className={cx("flex w-full items-center gap-3 rounded-[12px] px-2 py-1.5 text-left", i === active ? "bg-ink/6" : "hover:bg-ink/4")}
          >
            <img src={c.portrait.url} alt="" className="size-9 rounded-full object-cover" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-ink">@{c.name}</span>
              <span className="block truncate text-[12px] text-ink-3">{t("Giọng:", "Voice:")} {t(voiceLabel(c.voice))}</span>
            </span>
          </button>
        ))
      )}
    </div>
  );
}

function Slot({ label, asset, onPick, onClear, busy, required, add }: { label: string; asset: ComposerAsset | null; onPick: () => void; onClear?: () => void; busy?: boolean; required?: boolean; add?: boolean }) {
  const t = useStudioText();
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] font-medium text-ink-2">
        {label}
        {required && <span className="text-bad-ink"> *</span>}
      </span>
      {asset ? (
        <figure className="relative h-[68px] w-[104px]">
          <img src={asset.url} alt={`${label}: ${asset.name}`} className="size-full rounded-[12px] border border-line object-cover" />
          {onClear && (
            <IconButton label={t(`Bỏ ${label.toLowerCase()}`, `Remove ${label.toLowerCase()}`)} size="xs" variant="secondary" className="absolute -right-2 -top-2 size-6" onClick={onClear}>
              <X className="size-3" />
            </IconButton>
          )}
        </figure>
      ) : (
        <button
          type="button"
          onClick={onPick}
          disabled={busy}
          aria-label={t(`Chọn ${label.toLowerCase()}`, `Choose ${label.toLowerCase()}`)}
          className="flex h-[68px] w-[104px] items-center justify-center rounded-[12px] border border-dashed border-line-strong bg-surface/60 text-ink-3 transition-colors hover:bg-surface hover:text-ink disabled:opacity-50"
        >
          {busy ? <span className="text-[12px]">{t("Đang mở…", "Opening…")}</span> : add ? <Plus className="size-5" aria-hidden /> : <ImagePlus className="size-5" aria-hidden />}
        </button>
      )}
    </div>
  );
}

function EditVideoCard({ onClear, onRights }: { onClear: () => void; onRights: (checked: boolean) => void }) {
  const t = useStudioText();
  const { draft } = useComposer();
  const v = draft.editVideo!;
  const check = checkEditVideo({ name: v.name, bytes: v.bytes, durationMs: v.durationMs });
  const id = useId();
  return (
    <div className={cx("flex min-w-[320px] max-w-[460px] items-start gap-3 rounded-tile border bg-surface/70 p-2.5", check.ok ? "border-line" : "border-bad/40")}>
      <span className="flex size-12 shrink-0 items-center justify-center rounded-[10px] bg-ink/6 text-ink" aria-hidden>
        <Film className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium text-ink" title={v.name}>
          {t("Sửa video:", "Edit video:")} {v.name}
        </p>
        <p className="tabular text-[12px] text-ink-3">
          {(v.bytes / 1024 / 1024).toLocaleString("vi-VN", { maximumFractionDigits: 1 })} MB{v.durationMs != null ? t(` · ${Math.round(v.durationMs / 1000)} giây`, ` · ${Math.round(v.durationMs / 1000)} seconds`) : ""} · Omni 1.1 Flash
        </p>
        {!check.ok ? (
          <p className="mt-1 text-[12px] font-medium text-bad-ink" role="alert">
            {t(check.error)}
          </p>
        ) : (
          <>
            {check.note && <p className="mt-1 text-[12px] text-warn-ink">{t(check.note)}</p>}
            <label htmlFor={id} className="mt-1.5 flex cursor-pointer items-center gap-2 text-[13px] text-ink">
              <input id={id} type="checkbox" checked={v.rights} onChange={(e) => onRights(e.target.checked)} className="size-4 accent-[var(--color-ink)]" />
              {t("Tôi có quyền dùng video này", "You have the rights to use this video")}
            </label>
          </>
        )}
      </div>
      <IconButton label={t("Bỏ video", "Remove video")} size="xs" variant="quiet" onClick={onClear}>
        <X className="size-3.5" />
      </IconButton>
    </div>
  );
}

function OptionsPanel({ prefs, showWay, showCount, perUnit, total, jobCount }: { prefs: ComposerPrefs; showWay: boolean; showCount: boolean; perUnit: number; total: number; jobCount: number }) {
  const t = useStudioText();
  const video = prefs.kind === "video";
  const modelId = video ? prefs.videoModel : prefs.imageModel;
  const omni = video && isOmni(modelId);
  const aspects = aspectsFor(video ? "video_text" : "image");
  const set = (patch: Partial<ComposerPrefs>) => composer.setPrefs(patch);
  return (
    <div className="flex flex-col">
      <div className="grid gap-0 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <div className="flex flex-col gap-1 border-line p-4 md:border-r">
          <h3 className="px-2 pb-1 text-[13px] font-semibold text-ink">{video ? "Model video" : t("Model ảnh", "Image model")}</h3>
          <div role="radiogroup" aria-label="Model" className="flex flex-col gap-0.5">
            {modelsFor(video ? "video_text" : "image").map((m) => {
              const on = m.id === modelId;
              const price = m.id === "omni-1.2-flash" ? t("3–60 credit/bản", "3–60 credits/output") : video ? (isOmni(m.id) ? t("4–15 credit/bản", "4–15 credits/output") : t(`${unitPrice({ mode: "video_text", model: m.id })} credit/bản`, `${unitPrice({ mode: "video_text", model: m.id })} credits/output`)) : "0 credit";
              return (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => {
                    if (video && m.durations && !m.durations.includes(prefs.durationSec)) {
                      toast({ tone: "info", title: t("Độ dài đã đổi theo model", "Duration reset for the selected model") });
                      set({ videoModel: m.id, durationSec: m.defaultDuration ?? 4 });
                    } else set(video ? { videoModel: m.id } : { imageModel: m.id });
                  }}
                  className={cx("flex items-start gap-3 rounded-[14px] px-2.5 py-2 text-left transition-colors", on ? "bg-ink/5" : "hover:bg-ink/4")}
                >
                  <span className={cx("mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border", on ? "border-ink bg-ink text-on-ink" : "border-line-strong")} aria-hidden>
                    {on && <Check className="size-3" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
                      {m.label}
                    </span>
                    <span className="block text-[12px] text-ink-2">
                      {price} · {t(m.blurb)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="flex flex-col gap-4 p-4">
          {showWay && (
            <Group label={t("Cách tạo", "Creation method")}>
              <Segmented<VideoWay> label={t("Cách tạo", "Creation method")} size="sm" value={prefs.way} onChange={(way) => set({ way })} options={WAYS.map((w) => ({ value: w.value, label: t(w.label.vi, w.label.en) }))} />
            </Group>
          )}
          <Group label={t("Tỉ lệ", "Aspect ratio")}>
            <Segmented<Aspect> label={t("Tỉ lệ khung hình", "Aspect ratio")} size="sm" value={video ? prefs.videoAspect : prefs.imageAspect} onChange={(a) => set(video ? { videoAspect: a } : { imageAspect: a })} options={aspects.map((a) => ({ value: a, label: a }))} />
          </Group>
          {omni && (
            <>
              <Group label={t("Chất lượng", "Quality")}>
                <Segmented<Resolution> label={t("Chất lượng", "Quality")} size="sm" value={prefs.resolution} onChange={(r) => set({ resolution: r })} options={(["360p", "720p"] as const).map((r) => ({ value: r, label: r }))} />
              </Group>
              <Group label={t("Độ dài", "Duration")}>
                {modelById(modelId)?.durationControl === "slider" ? <div className="flex items-center gap-3">
                  <input type="range" min={3} max={15} step={1} aria-label={t("Độ dài", "Duration")} value={prefs.durationSec} onChange={(e) => set({ durationSec: Number(e.target.value) as Duration })} className="min-w-0 flex-1 accent-[var(--color-ink)]" />
                  <output className="w-16 shrink-0 text-right text-sm tabular text-ink">{t(`${prefs.durationSec} giây`, `${prefs.durationSec} seconds`)}</output>
                </div> : <Segmented<Duration> label={t("Độ dài", "Duration")} size="sm" value={prefs.durationSec} onChange={(d) => set({ durationSec: d })} options={(modelById(modelId)?.durations ?? []).map((d) => ({ value: d, label: t(`${d} giây`, `${d} seconds`) }))} />}
              </Group>
            </>
          )}
          {showCount && <Group label={t("Số bản", "Outputs")}>
            <Segmented<OutputCount> label={t("Số bản", "Outputs")} size="sm" value={prefs.count} onChange={(c) => set({ count: c })} options={([1, 2, 3, 4] as const).map((c) => ({ value: c, label: `x${c}` }))} />
          </Group>}
        </div>
      </div>
      <div className="flex flex-col items-center gap-1 border-t border-line px-4 py-3 text-center">
        <p className="tabular text-[13px] font-medium text-ink">
          {perUnit === 0 ? "0 credit" : t(`${perUnit} credit/bản · ${prefs.count} bản = ${perUnit * prefs.count} credit`, `${perUnit} credits/output · ${prefs.count} outputs = ${perUnit * prefs.count} credits`)}
          {jobCount > 1 ? t(` · ${jobCount} việc ≈ ${total} credit`, ` · ${jobCount} jobs ≈ ${total} credits`) : ""}
        </p>
        <p className="text-[12px] text-ink-3">{video && !omni ? t("Veo cố định 720p · 8 giây · ", "Veo is fixed at 720p · 8 seconds · ") : ""}{t("Giá Flow quan sát", "Observed Flow prices")} {t(PRICES_OBSERVED)}{t("; giá thật đọc trên nút tạo trước khi bấm.", "; the actual price is read from the create button before clicking.")}</p>
      </div>
    </div>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  const t = useStudioText();
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-semibold text-ink">{label}</span>
      <div className="overflow-x-auto">{children}</div>
    </div>
  );
}

function ProfilesPanel({ snap, prefs, multi }: { snap: Snapshot; prefs: ComposerPrefs; multi: boolean }) {
  const t = useStudioText();
  const auto = prefs.profiles === "auto";
  const picked = auto ? [] : (prefs.profiles as string[]);
  const toggle = (id: string) => {
    const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
    composer.setPrefs({ profiles: next.length ? next : "auto" });
  };
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={auto}
        onClick={() => composer.setPrefs({ profiles: "auto" })}
        className={cx("flex items-center gap-3 rounded-[14px] px-2.5 py-2 text-left", auto ? "bg-ink/5" : "hover:bg-ink/4")}
      >
        <span className="spark-fill flex size-8 items-center justify-center rounded-full text-on-ink" aria-hidden>
          <Users className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-ink">{t("Tự chọn hồ sơ", "Choose profiles automatically")}</span>
          <span className="block text-[12px] text-ink-2">{t("Hồ sơ rảnh nhận việc kế tiếp, ưu tiên nhiều credit", "The next job goes to an available profile, favoring more credits")}</span>
        </span>
        {auto && <Check className="size-4" aria-hidden />}
      </button>
      <div className="h-px bg-line" />
      <p className="px-1 text-[12px] font-medium text-ink-3">{t("Hoặc chọn hồ sơ cụ thể", "Or select specific profiles")}</p>
      <ul className="scroll-area -mx-1 flex max-h-[300px] flex-col gap-0.5 overflow-y-auto px-1">
        {snap.profiles.map((p) => {
          const r = readyForJobs(p);
          const on = picked.includes(p.id);
          return (
            <li key={p.id}>
              <button type="button" role="checkbox" aria-checked={on} onClick={() => toggle(p.id)} className={cx("flex w-full items-center gap-3 rounded-[14px] px-2 py-1.5 text-left", on ? "bg-surface shadow-sm" : "hover:bg-ink/4")}>
                <span className={cx("flex size-5 shrink-0 items-center justify-center rounded-md border", on ? "border-ink bg-ink text-on-ink" : "border-line-strong bg-surface")} aria-hidden>
                  {on && <Check className="size-3.5" />}
                </span>
                <Avatar index={p.avatar} size={30} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-ink">{p.name}</span>
                  <span className={cx("block truncate text-[12px]", r.ok ? "text-ink-2" : "text-warn-ink")}>{t(r.label)}</span>
                </span>
                {p.flow.credits != null && <span className="tabular text-[12px] font-medium text-ink-2">{p.flow.credits.toLocaleString("vi-VN")}</span>}
              </button>
            </li>
          );
        })}
      </ul>
      {multi && (
        <div className="flex flex-col gap-1.5 border-t border-line pt-2">
          <span className="px-1 text-[12px] font-medium text-ink-3">{t("Nhiều câu lệnh", "Multiple prompts")}</span>
          <Segmented
            label={t("Chia việc", "Distribute jobs")}
            size="sm"
            value={prefs.distribute}
            onChange={(v) => composer.setPrefs({ distribute: v })}
            options={[
              { value: "spread", label: t("Chia đều", "Split evenly") },
              { value: "each", label: t("Mỗi hồ sơ một lượt", "One copy per profile") },
            ]}
          />
        </div>
      )}
    </div>
  );
}
