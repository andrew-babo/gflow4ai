/**
 * StudioService — the main-process implementation behind the StudioApi contract.
 * Owns: the store, one runtime per profile (forwarder + Chrome session), live frames, settings.
 * Every input is re-validated here even though the UI validates too.
 */
import { chromeCloseReason } from "../../../src/studio/domain/chromeIdle";
import { EventEmitter } from "node:events";
import { nativeImage } from "electron";
import { createHash } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  FLOW_URL,
  GOOGLE_SIGNIN_URL,
  StudioError,
  type ChromeMode,
  type ChromeState,
  type Frame,
  type Profile,
  type ProfileInput,
  type ProxyCheck,
  type ProxyCheckTarget,
  type SessionState,
  type Settings,
  type Snapshot,
  type TabInfo,
  FLOW_HOME,
  type AssetView,
  type JobView,
  type FollowUpInput,
  type IdentityReport,
  type CharacterInput,
  type CharacterView,
  type VideoAssetView,
  type JobOrigin,
  type VoicePreview,
} from "../../../src/studio/api";
import { bindingState, characterHash, validateCharacter, voiceById, voicePreviewKey, voicePreviewRoute, type BindingState } from "../../../src/studio/domain/character";
import { fetchVoiceSample, type VoiceSample } from "./flow/voice";
import { storeProjectOf } from "../../../src/studio/domain/project";
import { probeVideoDuration } from "./media/probe";
import { LogoCleaner, type LogoEngine } from "./media/logo";
import { assessIdentity, identityProbeScript, parseIdentityProbe, type IdentityProbe } from "../../../src/studio/domain/identity";
import { IP_ENDPOINTS } from "./proxy/check";
import { checkEditVideo, EDIT_VIDEO_EXTS, EDIT_VIDEO_MAX_BYTES, estimateCredits, IMAGE_UPLOAD_MAX_BYTES, findUpscale, flowItemUrl, followUpsFor, localDayStart, planBatch, planEdit, planExtend, planSync, planUpscale, sniffMedia, usableCredits, type BatchInput } from "../../../src/studio/domain/flow";
import { TabControl } from "./chrome/tab";
import { FlowQueue, type QueueHost, type Readiness } from "./flow/queue";
import type { NetworkLease } from "./flow/lightwatch";
import { parseProxy, type ParsedProxy } from "../../../src/studio/domain/proxy";
import { canDelete, canStart, canStop, classifySession, validateProfile, type CookieLike } from "../../../src/studio/domain/profile";
import {
  chromeUiLocale,
  DEFAULT_NETWORK_PREFS,
  resolveNetwork,
  resolvePlainNetwork,
  sanitizeNetworkPrefs,
  validateNetworkPrefs,
  type AppliedNetwork,
  type NetworkIdentity,
  type NetworkPrefs,
} from "../../../src/studio/domain/network";
import { buildChromeArgs, isSafeStartUrl } from "./chrome/args";
import { prepareChromePrefs, type OwnedPrefs, type PrefsResult } from "./chrome/prefs";
import { centeredRect, isOffScreen, parkPosition, parkRect, WORK_WINDOW } from "../../../src/studio/domain/window";
import { readCookieNames } from "./chrome/cookies";
import { tileLayout, type Rect } from "./chrome/layout";
import type { ChromeInstall } from "./chrome/locate";
import { PlainChromeError, type PlainChrome } from "./chrome/plain";
import type { ChromeExit, ChromeSession, Emulation, FileChooserRequest } from "./chrome/session";
import { parseLiveInput } from "../../../src/studio/domain/liveInput";
import { behaviorFor } from "../../../src/studio/domain/behavior";
import type { Forwarder } from "./proxy/forwarder";
import { sanitizeSettings, type AssetSource, type JobRecord, type OutputRecord, type ProfileRecord, type Store } from "./store";
import type { Vault } from "./vault";
import { ApiController } from "./api/controller";
import { keyIdOfOwner } from "../../../src/studio/domain/apiRules";
import { JOB_WINDOW_DEFAULT, nextJobWindow } from "../../../src/studio/domain/composer";
import type { OwnerCap } from "../../../src/studio/domain/schedule";

export type LogFn = (level: "info" | "warn" | "error", msg: string, meta?: Record<string, unknown>) => void;

export interface ServiceDeps {
  dataDir: string;
  store: Store;
  vault: Vault;
  version: string;
  platform: string;
  locateChrome(override: string | null): ChromeInstall;
  createSession(chromePath: string, args: string[], opts: { emulation: Emulation | null; initialUrl?: string | undefined; env?: Record<string, string> | undefined }): ChromeSession;
  /** Plain Chrome (no control connection) for signing in by hand. */
  createPlain(chromePath: string, args: string[], opts: { env?: Record<string, string> | undefined }): PlainChrome;
  /** Cookie names/hosts from a profile's cookie store on disk; null = no store yet. Throws while Chrome locks it. */
  readCookies?: (userDataDir: string) => Promise<CookieLike[] | null>;
  /** The machine's IANA time zone (what a plain Chrome shows). */
  machineTimeZone?: () => string | null;
  /** Writes Flow Studio's few Chrome preferences before launch (tests inject a fake). */
  preparePrefs?: (userDataDir: string, owned: OwnedPrefs) => Promise<PrefsResult>;
  startForwarder(p: ParsedProxy): Promise<Forwarder>;
  checkVia(port: number): Promise<ProxyCheck>;
  now?: () => number;
  log?: LogFn;
  removeDir?: (dir: string) => Promise<void>;
  /** Frame/session loop period; tests shorten it. */
  tickMs?: number;
  /** Bounds of every display (parking puts a window left of all of them). */
  getDisplays?: () => Rect[];
  /** Screen work area for tiling Chrome windows (Electron `screen.getPrimaryDisplay().workArea`). */
  getWorkArea?: () => Rect;
  /** Windows: hide/show a parked Chrome's taskbar button (best effort). */
  setTaskbarHidden?: (pid: number, hide: boolean) => Promise<number>;
  /** macOS keeps window bounds on the display. Hide only this profile's browser process. */
  setProfileHidden?: (pid: number, hide: boolean) => Promise<boolean>;
  /** How often a running profile's proxy is re-checked after the forwarder saw failures. */
  healthEveryMs?: number;
  /** System file picker for a page's upload button clicked from the live view; resolves to absolute paths ([] = cancelled). */
  pickFiles?: (opts: { multiple: boolean; title: string }) => Promise<string[]>;
  /** Library folder used when Settings.libraryDir is empty (Documents\Flow Studio on Windows). */
  defaultLibraryDir?: string;
  /** Fetches a preset voice's sample (tests inject a fake; default downloads Flow's public WAV, AC-VOI-04). */
  fetchVoiceSample?: (voiceId: string, dir: string, opts: { proxyPort: number | null }) => Promise<VoiceSample>;
  /** Bundled logo-removal engine ("Xoá logo Gemini"); absent = this build cannot clean videos. */
  logoEngine?: LogoEngine | null;
  /** Tests: replace the remote tunnel's process/network pieces (docs/build-2.3). */
  tunnel?: Partial<import("./api/tunnel").TunnelDeps>;
  /** Test hooks for the generation queue. */
  queue?: Partial<Pick<QueueHost, "download" | "createDriver" | "tickMs" | "random" | "lightQualified" | "lightOverrides" | "jobsPerProfile">> & { workTab?: (id: string) => Promise<TabControl> };
}

interface Runtime {
  state: ChromeState;
  startedAt: number | null;
  error: string | null;
  /** Mode of the current/last launch. */
  mode: ChromeMode;
  session: ChromeSession | null;
  plain: PlainChrome | null;
  forwarder: Forwarder | null;
  tabs: TabInfo[];
  token: number;
  lastFrameAt: number;
  lastActiveCheck: number;
  lastSessionCheck: number;
  capturing: boolean;
  sessionTimer: ReturnType<typeof setTimeout> | null;
  healthAt: number;
  healthBusy: boolean;
  seenFailures: number;
  /** Identity applied to the running Chrome (time zone / languages). */
  identity: NetworkIdentity | null;
  /** The controlled window is off every screen (watched in the app). */
  parked: boolean;
  /** Live-view control: capture quickly until this time so the picture follows the person's clicks. */
  burstUntil: number;
  burstTimer: ReturnType<typeof setTimeout> | null;
  /** Closed by the queue while a video is made ("chờ nhẹ"); cleared when that job lets go or Chrome opens. */
  resting: boolean;
  /** Called when the person opens this profile's Chrome themselves (a light wait hands its job back to Flow). */
  takeovers: Set<() => void>;
  /** Since when this controlled Chrome has had nothing to do (AC-RES-02/03); null = busy or not running. */
  idleSince: number | null;
  /** The queue used this Chrome for a job since it was opened. */
  worked: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_HOSTS = /(^|\.)accounts\.google\.com$|(^|\.)labs\.google$|^flow\.google\.com$/;
const MAX_CAPTURES_IN_FLIGHT = 3;
/** Live-view control: first picture shortly after an input, then every LIVE_FRAME_MS for LIVE_BURST_MS. */
const LIVE_FIRST_FRAME_MS = 90;
const LIVE_FRAME_MS = 220;
const LIVE_BURST_MS = 1500;
const SESSION_RECHECK_MS = 60_000;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class StudioService extends EventEmitter {
  private readonly runtimes = new Map<string, Runtime>();
  /** Forwarders a waiting job still uses although their Chrome exited ("chờ nhẹ"); closed when the last lease goes. */
  private readonly fwdLeases = new Map<Forwarder, number>();
  private readonly fwdKept = new Set<Forwarder>();
  private readonly frames = new Map<string, Frame>();
  /** Voice samples being fetched, so two clicks on "Nghe thử" share one download. */
  private readonly voiceFetches = new Map<string, Promise<VoicePreview>>();
  private settings: Settings;
  private focusId: string | null = null;
  private inFlight = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  /** Newest jobs kept in the snapshot; grows only when the user loads older history (reset on restart). */
  private jobWindow = JOB_WINDOW_DEFAULT;
  private chromeCache: { at: number; value: ChromeInstall } | null = null;
  private shuttingDown = false;
  private readonly now: () => number;
  private readonly log: LogFn;
  readonly queue: FlowQueue;
  /** "Xoá logo Gemini": cleans saved videos one at a time on this computer (original kept). */
  readonly logo: LogoCleaner;
  /** Local API + MCP server (off unless the user turns it on in Settings). */
  readonly api: ApiController;

  constructor(private readonly deps: ServiceDeps) {
    super();
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.settings = deps.store.getSettings();
    this.timer = setInterval(() => this.tick(), deps.tickMs ?? 1000);
    this.timer.unref?.();
    this.logo = new LogoCleaner({ store: deps.store, engine: deps.logoEngine ?? null, probe: (f) => probeVideoDuration(f), probeImage: async (f) => { const image = nativeImage.createFromPath(f); return image.isEmpty() ? null : image.getSize(); }, log: this.log, changed: () => this.publish() });
    this.queue = new FlowQueue({
      store: deps.store,
      now: this.now,
      log: this.log,
      settings: () => this.settings,
      readiness: (id) => this.queueReadiness(id),
      startChrome: (id) => this.startForQueue(id),
      leaseNetwork: (id) => this.leaseNetwork(id),
      restChrome: (id) => this.restChrome(id),
      workTab: deps.queue?.workTab ?? ((id) => this.workTab(id)),
      forwarderPort: (id) => this.runtimes.get(id)?.forwarder?.port ?? null,
      libraryDir: () => this.libraryDir(),
      uploadDir: () => path.join(deps.dataDir, "uploads"),
      changed: () => this.publish(),
      outputSaved: (id) => void this.logo.enqueue(id, { enabled: this.settings.removeLogo }),
      ownerCaps: () => this.ownerCaps(),
      ...(deps.queue?.download ? { download: deps.queue.download } : {}),
      ...(deps.queue?.createDriver ? { createDriver: deps.queue.createDriver } : {}),
      ...(deps.queue?.tickMs ? { tickMs: deps.queue.tickMs } : {}),
      ...(deps.queue?.random ? { random: deps.queue.random } : {}),
      ...(deps.queue?.lightQualified ? { lightQualified: deps.queue.lightQualified } : {}),
      ...(deps.queue?.lightOverrides ? { lightOverrides: deps.queue.lightOverrides } : {}),
      ...(deps.queue?.jobsPerProfile ? { jobsPerProfile: deps.queue.jobsPerProfile } : {}),
    });
    this.api = new ApiController({
      service: this,
      store: deps.store,
      now: this.now,
      log: this.log,
      version: deps.version,
      dataDir: deps.dataDir,
      settings: () => this.settings,
      saveApiSettings: (enabled, port) => {
        this.settings = sanitizeSettings({ ...this.settings, apiEnabled: enabled, apiPort: port }, this.settings);
        this.deps.store.saveSettings(this.settings);
        this.publish();
      },
      saveRemoteSettings: (patch) => {
        this.settings = sanitizeSettings({ ...this.settings, ...patch }, this.settings);
        this.deps.store.saveSettings(this.settings);
        this.publish();
      },
      vaultAvailable: () => deps.vault.available(),
      ...(deps.tunnel ? { tunnel: deps.tunnel } : {}),
    });
    // Remote access needs the API server (AC-RMT-01); a leftover tunnel from a crash is cleaned up either way.
    if (this.settings.apiEnabled) void this.api.restore();
    else void this.api.tunnel.cleanupOrphan().catch(() => "none");
    this.logo.resume();
  }

  // ───────────────────────── snapshot ─────────────────────────

  private runtime(id: string): Runtime {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = { state: "stopped", mode: "control", startedAt: null, error: null, session: null, plain: null, forwarder: null, tabs: [], token: 0, lastFrameAt: 0, lastActiveCheck: 0, lastSessionCheck: 0, capturing: false, sessionTimer: null, healthAt: 0, healthBusy: false, seenFailures: 0, identity: null, parked: false, burstUntil: 0, burstTimer: null, resting: false, takeovers: new Set(), idleSince: null, worked: false };
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  private chrome(): ChromeInstall {
    const t = this.now();
    if (!this.chromeCache || t - this.chromeCache.at > 10_000) this.chromeCache = { at: t, value: this.deps.locateChrome(this.settings.chromePath) };
    return this.chromeCache.value;
  }

  private toProfile(r: ProfileRecord): Profile {
    const rt = this.runtimes.get(r.id);
    return {
      id: r.id,
      name: r.name,
      avatar: r.avatar,
      note: r.note,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastOpenedAt: r.lastOpenedAt,
      proxy: r.proxy ? { scheme: r.proxy.scheme, host: r.proxy.host, port: r.proxy.port, username: r.proxy.username, hasPassword: r.proxy.hasPassword, lastCheck: r.lastCheck } : null,
      chrome: {
        state: rt?.state ?? "stopped",
        mode: rt && (rt.state === "starting" || rt.state === "running" || rt.state === "stopping") ? rt.mode : null,
        startedAt: rt?.startedAt ?? null,
        error: rt?.error ?? null,
        tabs: rt?.tabs ?? [],
        parked: !!rt && rt.state === "running" && rt.mode === "control" && rt.parked,
        resting: !!rt && rt.resting && (rt.state === "stopped" || rt.state === "stopping"),
      },
      session: r.session,
      network: { prefs: r.network.prefs, applied: r.network.applied },
      flow: { credits: r.flow.credits, creditsAt: r.flow.creditsAt },
    };
  }

  snapshot(): Snapshot {
    return {
      profiles: this.deps.store.list().map((r) => this.toProfile(r)),
      settings: { ...this.settings },
      env: {
        mode: "desktop",
        version: this.deps.version,
        platform: this.deps.platform,
        chrome: this.chrome(),
        vault: { available: this.deps.vault.available() },
        dataDir: this.deps.dataDir,
        libraryDir: this.libraryDir(),
        logoEngine: this.logo.available,
      },
      ...this.jobsPart(),
      queue: this.queue.view(),
      characters: this.characterViews(),
      api: this.api.view(),
    };
  }

  /** Pushes a fresh snapshot (the API controller changed keys or the server state). */
  refreshSnapshot() {
    this.publish();
  }

  characterList(): CharacterView[] {
    return this.characterViews();
  }

  /** Local characters with the state of their build in each profile's store project (S07). */
  private characterViews(): CharacterView[] {
    const { store } = this.deps;
    const storeOf = new Map(store.list().map((p) => [p.id, storeProjectOf(store.projectsOf(p.id))?.flowProjectId ?? null]));
    const asset = (token: string): AssetView => {
      const a = store.getAsset(token);
      return { token, name: a?.name ?? "", bytes: a?.bytes ?? 0, url: `fsmedia://asset/${token}` };
    };
    return store.listCharacters().map((c) => {
      const bindings: Record<string, BindingState> = {};
      const bindingErrors: Record<string, string> = {};
      for (const b of store.bindingsOf({ characterId: c.id })) {
        if (!storeOf.has(b.profileId) || storeOf.get(b.profileId) !== b.projectId) continue;
        bindings[b.profileId] = bindingState(b, c.contentHash);
        if (b.error && bindings[b.profileId] !== "ready") bindingErrors[b.profileId] = b.error;
      }
      return { id: c.id, name: c.name, personality: c.personality, portrait: asset(c.portrait), body: c.body ? asset(c.body) : null, voice: c.voice, contentHash: c.contentHash, createdAt: c.createdAt, updatedAt: c.updatedAt, bindings, bindingErrors };
    });
  }

  private publish() {
    // Unthrottled, cheap signal for the API's long-polls; the snapshot below is batched.
    this.emit("changed");
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.emit("snapshot", this.snapshot());
    }, 30);
  }

  private must(id: string): ProfileRecord {
    const r = UUID.test(id) ? this.deps.store.get(id) : null;
    if (!r) throw new StudioError("Không tìm thấy hồ sơ", "not_found");
    return r;
  }

  profileDir(id: string): string {
    if (!UUID.test(id)) throw new StudioError("Mã hồ sơ không hợp lệ", "invalid");
    const root = path.resolve(this.deps.dataDir, "profiles");
    const dir = path.resolve(root, id);
    if (path.dirname(dir) !== root) throw new StudioError("Đường dẫn hồ sơ không hợp lệ", "invalid");
    return dir;
  }

  // ───────────────────────── profiles ─────────────────────────

  private parseProxyChange(input: ProfileInput): ParsedProxy | null | undefined {
    if (input.proxy.mode === "keep") return undefined;
    if (input.proxy.mode === "none") return null;
    const r = parseProxy(input.proxy.raw);
    if (!r.ok) throw new StudioError(r.error, "invalid", { proxy: r.error });
    return r.value;
  }

  private validate(input: ProfileInput, otherNames: string[]) {
    const v = validateProfile(input, otherNames);
    if (!v.ok) throw new StudioError(Object.values(v.errors)[0] ?? "Thông tin chưa hợp lệ", "invalid", v.errors as Record<string, string>);
    return v.value;
  }

  private networkPrefs(input: ProfileInput): NetworkPrefs | undefined {
    if (input.network === undefined) return undefined;
    const prefs = sanitizeNetworkPrefs(input.network);
    const errors = validateNetworkPrefs(prefs);
    const first = Object.values(errors)[0];
    if (first) throw new StudioError(first, "invalid", errors as Record<string, string>);
    return prefs;
  }

  async createProfile(input: ProfileInput): Promise<Profile> {
    const fields = this.validate(input, this.deps.store.list().map((p) => p.name));
    const proxy = this.parseProxyChange(input) ?? null;
    const network = this.networkPrefs(input) ?? DEFAULT_NETWORK_PREFS;
    const rec = this.deps.store.insert({ id: randomUUID(), ...fields, proxy, network }, this.now());
    this.log("info", "profile created", { id: rec.id, proxy: !!proxy });
    this.publish();
    return this.toProfile(rec);
  }

  async updateProfile(id: string, input: ProfileInput): Promise<Profile> {
    this.must(id);
    const rt = this.runtime(id);
    const fields = this.validate(
      input,
      this.deps.store
        .list()
        .filter((p) => p.id !== id)
        .map((p) => p.name),
    );
    const proxy = this.parseProxyChange(input);
    if (proxy !== undefined && rt.state !== "stopped" && rt.state !== "error") {
      throw new StudioError("Đóng Chrome của hồ sơ này trước khi đổi proxy", "running", { proxy: "Đóng Chrome trước khi đổi proxy" });
    }
    const network = this.networkPrefs(input);
    const rec = this.deps.store.update(id, fields, proxy, this.now(), network);
    this.publish();
    return this.toProfile(rec);
  }

  async deleteProfile(id: string): Promise<void> {
    this.must(id);
    const rt = this.runtime(id);
    if (!canDelete(rt.state)) throw new StudioError("Đóng Chrome của hồ sơ này trước khi xoá", "running");
    await this.queue.forgetProfile(id);
    const dir = this.profileDir(id);
    const remove = this.deps.removeDir ?? ((d: string) => fs.rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }));
    try {
      await remove(dir);
    } catch (e) {
      this.log("warn", "profile dir removal failed", { id, error: errMsg(e) });
      throw new StudioError("Chưa xoá được thư mục hồ sơ — có thể Chrome của hồ sơ vẫn đang chạy ngầm. Đợi vài giây rồi thử lại.", "busy");
    }
    this.deps.store.delete(id);
    this.runtimes.delete(id);
    this.frames.delete(id);
    if (this.focusId === id) this.focusId = null;
    this.log("info", "profile deleted", { id });
    this.publish();
  }

  // ───────────────────────── proxy ─────────────────────────

  async checkProxy(target: ProxyCheckTarget): Promise<ProxyCheck> {
    if ("raw" in target) {
      const r = parseProxy(target.raw);
      if (!r.ok) throw new StudioError(r.error, "invalid", { proxy: r.error });
      return this.checkWithTemporaryForwarder(r.value);
    }
    this.must(target.profileId);
    const secret = this.deps.store.secret(target.profileId);
    if (!secret) throw new StudioError("Hồ sơ này chưa có proxy", "no_proxy");
    const rt = this.runtime(target.profileId);
    const fwd = rt.forwarder;
    const result = fwd ? await this.deps.checkVia(fwd.port) : await this.checkWithTemporaryForwarder(secret);
    this.deps.store.setLastCheck(target.profileId, result);
    if (fwd && rt.forwarder === fwd) await this.followExit(target.profileId, rt, result);
    this.publish();
    return result;
  }

  private async checkWithTemporaryForwarder(p: ParsedProxy): Promise<ProxyCheck> {
    const fwd = await this.deps.startForwarder(p);
    try {
      return await this.deps.checkVia(fwd.port);
    } finally {
      await fwd.close().catch(() => {});
    }
  }

  // ───────────────────────── chrome ─────────────────────────

  private activeCount(): number {
    let n = 0;
    for (const rt of this.runtimes.values()) if (rt.state === "starting" || rt.state === "running" || rt.state === "stopping") n++;
    return n;
  }

  private machineTz(): string | null {
    try {
      return this.deps.machineTimeZone ? this.deps.machineTimeZone() : Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return null;
    }
  }

  async startChrome(id: string, opts?: { url?: string; mode?: ChromeMode; queue?: boolean }): Promise<void> {
    if (this.shuttingDown) throw new StudioError("Flow Studio đang đóng", "closing");
    const rec = this.must(id);
    const rt = this.runtime(id);
    if (!canStart(rt.state)) return;
    // The person opens a Chrome the queue closed for a wait: that job goes back to Flow's page (no new generation).
    if (!opts?.queue) for (const cb of [...rt.takeovers]) cb();
    const active = this.activeCount();
    if (active >= this.settings.maxRunning) {
      throw new StudioError(`Đang mở ${active}/${this.settings.maxRunning} Chrome — đóng bớt hoặc tăng giới hạn trong Cài đặt`, "limit");
    }
    if (opts?.url !== undefined && !isSafeStartUrl(opts.url)) throw new StudioError("Chỉ mở được địa chỉ http/https", "invalid");
    const chrome = this.deps.locateChrome(this.settings.chromePath);
    this.chromeCache = { at: this.now(), value: chrome };
    if (!chrome.found || !chrome.path) {
      throw new StudioError("Chưa tìm thấy Google Chrome — cài Chrome hoặc chọn đường dẫn trong Cài đặt", "no_chrome");
    }
    const mode: ChromeMode = opts?.mode === "plain" ? "plain" : "control";
    const url = opts?.url ?? (mode === "plain" || rec.session.state !== "signed_in" ? GOOGLE_SIGNIN_URL : FLOW_URL);

    const token = ++rt.token;
    rt.state = "starting";
    rt.mode = mode;
    rt.error = null;
    this.publish();
    const cancelled = () => rt.token !== token;

    let fwd: Forwarder | null = null;
    let session: ChromeSession | null = null;
    let plain: PlainChrome | null = null;
    try {
      const secret = this.deps.store.secret(id);
      let check: ProxyCheck | null = null;
      if (secret) {
        fwd = await this.deps.startForwarder(secret);
        // Pre-flight through the exact forwarder Chrome will use: fail closed before Chrome exists.
        check = await this.deps.checkVia(fwd.port);
        this.deps.store.setLastCheck(id, check);
        if (!check.ok) throw new StudioError(`Proxy không kết nối được nên em chưa mở Chrome (không lộ IP thật): ${check.error ?? "lỗi không rõ"}`, "proxy");
      }
      if (cancelled()) throw new StudioError("Đã huỷ mở Chrome", "cancelled");

      // Time zone / languages must match the exit the pre-flight just saw — or Chrome does not open.
      // A plain Chrome cannot change its clock (no control connection): it keeps the machine's, and says so.
      const net = mode === "plain" ? resolvePlainNetwork(rec.network.prefs, { hasProxy: !!secret, check }, this.machineTz()) : resolveNetwork(rec.network.prefs, { hasProxy: !!secret, check });
      if (!net.ok) throw new StudioError(`${net.error}. Em chưa mở Chrome để giờ/ngôn ngữ không lệch với IP.`, "network", { [net.field]: net.error });
      const identity: NetworkIdentity & Partial<Pick<AppliedNetwork, "machineClock" | "wantedTimezone">> = net.value;

      const dir = this.profileDir(id);
      await fs.mkdir(dir, { recursive: true });
      const prepare = this.deps.preparePrefs ?? prepareChromePrefs;
      const uiLocale = chromeUiLocale(identity.languages?.[0]);
      const { hasWindowPlacement, windowPlacement } = await prepare(dir, { languages: identity.languages, uiLocale, proxied: !!fwd });
      const displays = this.displays();
      const park = mode === "control" && this.settings.parkChrome && displays.length > 0;
      // A window last closed while parked must not reopen off-screen when it is meant to be seen.
      const lost = !park && !!windowPlacement && isOffScreen(windowPlacement, displays);
      const visible = lost ? centeredRect(this.deps.getWorkArea?.() ?? displays[0]!) : null;
      const locale = this.deps.platform.startsWith("darwin") ? uiLocale : null;
      const emulation = mode === "control" && (identity.timezone || locale)
        ? { timezoneId: identity.timezone ?? "", ...(locale ? { locale } : {}) }
        : null;
      const args = buildChromeArgs({
        userDataDir: dir,
        proxyServer: fwd?.address ?? null,
        // With an override, Chrome starts blank and the session opens the page once every override is in place.
        startUrl: emulation ? "about:blank" : url,
        lang: uiLocale,
        // Chrome remembers each profile's window; only the very first launch gets a default size.
        windowSize: park || lost || !hasWindowPlacement ? WORK_WINDOW : undefined,
        windowPosition: park && !this.deps.setProfileHidden ? parkPosition(displays) : visible ? { x: visible.x, y: visible.y } : undefined,
        control: mode === "control",
        // Taskbar title for the window Flow Studio cannot see (plain); the controlled one is reached from the app.
        windowName: mode === "plain" ? rec.name : undefined,
      });
      // Windows: Local State + --lang; Linux builds read the display language from LANGUAGE.
      const env = uiLocale ? { LANGUAGE: uiLocale.replace("-", "_") } : undefined;

      if (mode === "plain") {
        const pc = this.deps.createPlain(chrome.path, args, { env });
        plain = pc;
        rt.plain = pc;
        rt.forwarder = fwd;
        pc.on("exit", (e: ChromeExit) => this.onPlainExit(id, pc, e));
        await pc.start();
        if (cancelled() || rt.plain !== pc) {
          await pc.stop().catch(() => {});
          return;
        }
        this.markRunning(id, rt, identity, check);
        this.log("info", "plain chrome started", { id, proxy: !!fwd, languages: identity.languages, machineClock: identity.timezone, wantedTimezone: identity.wantedTimezone });
        this.publish();
        return;
      }

      session = this.deps.createSession(chrome.path, args, { emulation, initialUrl: emulation ? url : undefined, env });
      const s = session;
      rt.session = s;
      rt.forwarder = fwd;
      s.on("tabs", () => {
        if (rt.session !== s) return;
        const before = rt.tabs;
        rt.tabs = s.listTabs();
        if (rt.state === "running" && sessionRelevantChange(before, rt.tabs)) this.scheduleSessionCheck(id, 2500);
        this.publish();
      });
      s.on("exit", (e: ChromeExit) => this.onExit(id, s, e));
      s.on("file-chooser", (req: FileChooserRequest) => void this.onFileChooser(id, s, req));
      await s.start();
      if (cancelled() || rt.session !== s) {
        await s.stop().catch(() => {});
        return;
      }
      this.markRunning(id, rt, identity, check);
      this.queue.releaseManualHold(id);
      rt.tabs = s.listTabs();
      await this.placeWindow(id, rt, s, park);
      this.log("info", "chrome started", { id, proxy: !!fwd, tabs: rt.tabs.length, timezone: identity.timezone, languages: identity.languages });
      this.publish();
      this.scheduleSessionCheck(id, 4000);
    } catch (e) {
      if (session && !session.hasExited) await session.stop(3000).catch(() => {});
      if (plain && !plain.hasExited) await plain.stop(3000).catch(() => {});
      if (rt.forwarder === fwd || !rt.forwarder) {
        this.closeForwarder(fwd);
        rt.forwarder = null;
      }
      if (rt.session === session) rt.session = null;
      if (rt.plain === plain) rt.plain = null;
      rt.tabs = [];
      rt.startedAt = null;
      if ((e instanceof StudioError && e.code === "cancelled") || cancelled()) {
        rt.state = "stopped";
        rt.error = null;
        this.publish();
        return;
      }
      rt.state = "error";
      rt.error =
        e instanceof StudioError && e.code === "proxy"
          ? "Proxy không kết nối được — Chrome chưa mở để không lộ IP thật"
          : e instanceof StudioError && e.code === "network"
            ? "Không khớp được giờ/ngôn ngữ với IP — Chrome chưa mở"
            : errMsg(e);
      this.log("warn", "chrome start failed", { id, mode, error: errMsg(e), diagnostics: (session?.diagnostics ?? plain?.diagnostics)?.slice(-600) });
      this.publish();
      if (e instanceof StudioError) throw e;
      throw new StudioError(errMsg(e), e instanceof PlainChromeError && e.code === "handoff" ? "busy" : "chrome");
    }
  }

  private markRunning(id: string, rt: Runtime, identity: NetworkIdentity & Partial<Pick<AppliedNetwork, "machineClock" | "wantedTimezone">>, check: ProxyCheck | null) {
    rt.state = "running";
    rt.idleSince = null;
    rt.worked = false;
    rt.resting = false;
    rt.identity = identity;
    this.deps.store.setNetworkApplied(id, { ...identity, at: this.now(), countryCode: check?.countryCode });
    rt.startedAt = this.now();
    rt.tabs = [];
    rt.lastFrameAt = 0;
    rt.healthAt = this.now();
    rt.seenFailures = 0;
    this.deps.store.touchOpened(id, this.now());
  }

  /** The plain Chrome closed (by the user, by us, or it crashed): release the proxy and read the session from disk. */
  private onPlainExit(id: string, pc: PlainChrome, e: ChromeExit) {
    const rt = this.runtimes.get(id);
    if (!rt || rt.plain !== pc) return;
    const fwd = rt.forwarder;
    rt.plain = null;
    rt.forwarder = null;
    rt.tabs = [];
    rt.startedAt = null;
    rt.identity = null;
    this.closeForwarder(fwd);
    if (rt.state !== "starting") {
      if (e.requested || e.code === 0) {
        rt.state = "stopped";
        rt.error = null;
      } else {
        rt.state = "error";
        rt.error = `Chrome đã thoát bất ngờ (mã ${e.code ?? e.signal ?? "?"})`;
      }
    }
    this.log(rt.state === "error" ? "warn" : "info", "plain chrome exited", { id, code: e.code, signal: e.signal, requested: e.requested });
    this.publish();
    if (rt.state !== "starting" && !this.shuttingDown) void this.sessionFromDisk(id, 4).catch(() => {});
  }

  private onExit(id: string, s: ChromeSession, e: ChromeExit) {
    const rt = this.runtimes.get(id);
    if (!rt || rt.session !== s) return;
    const fwd = rt.forwarder;
    rt.session = null;
    rt.forwarder = null;
    rt.tabs = [];
    rt.startedAt = null;
    rt.identity = null;
    if (rt.sessionTimer) clearTimeout(rt.sessionTimer);
    rt.sessionTimer = null;
    if (rt.burstTimer) clearTimeout(rt.burstTimer);
    rt.burstTimer = null;
    this.frames.delete(id);
    this.closeForwarder(fwd);
    if (e.requested || e.code === 0 || rt.state === "starting") {
      // Window closed by the user, or by us — a normal stop (AC-PRF-07). Start failures are reported by startChrome.
      if (rt.state !== "starting") {
        rt.state = "stopped";
        rt.error = null;
      }
    } else {
      rt.state = "error";
      rt.error = `Chrome đã thoát bất ngờ (mã ${e.code ?? e.signal ?? "?"})`;
    }
    this.log(rt.state === "error" ? "warn" : "info", "chrome exited", { id, code: e.code, signal: e.signal, requested: e.requested });
    this.publish();
  }

  /** Closes a forwarder unless a waiting job still holds it (then the last lease closes it). */
  private closeForwarder(fwd: Forwarder | null) {
    if (!fwd) return;
    if ((this.fwdLeases.get(fwd) ?? 0) > 0) {
      this.fwdKept.add(fwd);
      return;
    }
    void fwd.close().catch(() => {});
  }

  /**
   * "Chờ nhẹ": keeps the profile's network route for one waiting job, even after its Chrome exits — the forwarder
   * of its proxy, or direct for a profile without one. Null when there is nothing safe to keep (a proxied profile
   * without its forwarder never gets a direct route).
   */
  leaseNetwork(id: string): NetworkLease | null {
    const rec = this.deps.store.get(id);
    const rt = this.runtimes.get(id);
    if (!rec || !rt || rt.state !== "running" || !rt.session || rt.plain) return null;
    const fwd = rt.forwarder;
    if (rec.proxy && !fwd) return null;
    if (fwd) this.fwdLeases.set(fwd, (this.fwdLeases.get(fwd) ?? 0) + 1);
    let released = false;
    const offs = new Set<() => void>();
    return {
      route: fwd ? { kind: "proxied", port: fwd.port } : { kind: "direct" },
      port: fwd?.port ?? null,
      release: () => {
        if (released) return;
        released = true;
        for (const off of offs) off();
        offs.clear();
        if (rt.resting) {
          rt.resting = false;
          this.publish();
        }
        if (!fwd) return;
        const n = (this.fwdLeases.get(fwd) ?? 1) - 1;
        if (n > 0) this.fwdLeases.set(fwd, n);
        else {
          this.fwdLeases.delete(fwd);
          if (this.fwdKept.delete(fwd)) void fwd.close().catch(() => {});
        }
      },
      onTakeover: (cb) => {
        rt.takeovers.add(cb);
        const off = () => void rt.takeovers.delete(cb);
        offs.add(off);
        return () => {
          off();
          offs.delete(off);
        };
      },
    };
  }

  /**
   * "Chờ nhẹ": closes the profile's controlled Chrome while Flow makes a video. Never a plain (sign-in) Chrome,
   * a window the person brought out, or one they used in the live view within the last minute.
   */
  async restChrome(id: string): Promise<boolean> {
    const rt = this.runtimes.get(id);
    if (!rt || rt.state !== "running" || !rt.session || rt.plain || rt.mode !== "control") return false;
    if (!rt.parked || rt.burstUntil > this.now() - 60_000) return false;
    const s = rt.session;
    rt.token++;
    rt.resting = true;
    rt.state = "stopping";
    this.publish();
    await s.stop().catch(() => {});
    if (rt.state === "stopping") {
      rt.state = "stopped";
      this.publish();
    }
    this.log("info", "chrome resting while flow works", { id });
    return true;
  }

  async stopChrome(id: string): Promise<void> {
    this.must(id);
    const rt = this.runtime(id);
    if (!canStop(rt.state)) return;
    // The user closed it on purpose: the queue must not reopen it behind their back.
    if (this.queue.view().active[id] || this.deps.store.queuedJobs().some((j) => j.profileId === id || j.pool.includes(id))) {
      this.queue.hold(id, "Anh đã đóng Chrome của hồ sơ này — bấm Cho chạy tiếp để app dùng lại");
    }
    rt.token++; // cancels a start still in its proxy pre-flight
    const s = rt.session ?? rt.plain;
    if (!s) {
      rt.state = "stopped";
      this.publish();
      return;
    }
    rt.state = "stopping";
    this.publish();
    await s.stop();
    if (rt.state === "stopping") {
      rt.state = "stopped";
      this.publish();
    }
  }

  private live(id: string): ChromeSession {
    this.must(id);
    const rt = this.runtime(id);
    if (rt.state === "running" && rt.plain) throw new StudioError("Chrome thường không điều khiển được từ app — anh thao tác trực tiếp trong cửa sổ Chrome", "plain");
    if (rt.state !== "running" || !rt.session) throw new StudioError("Chrome của hồ sơ này đang tắt", "stopped");
    return rt.session;
  }

  async focusChrome(id: string): Promise<void> {
    this.must(id);
    const rt = this.runtime(id);
    if (rt.state === "running" && rt.plain) {
      const raised = await rt.plain.focus().catch(() => false);
      if (!raised) throw new StudioError(this.deps.platform.startsWith("darwin-")
        ? "Chưa đưa được cửa sổ Chrome lên — anh bấm vào Chrome trên Dock"
        : "Chưa đưa được cửa sổ Chrome lên — anh bấm vào Chrome trên thanh tác vụ", "unsupported");
      return;
    }
    const s = this.live(id);
    if (rt.parked) {
      const area = this.deps.getWorkArea?.() ?? this.displays()[0];
      if (this.deps.setProfileHidden) await this.setHidden(s, false);
      else if (area) await s.setBounds(centeredRect(area));
      rt.parked = false;
      this.taskbar(id, rt, false);
      this.publish();
    }
    await s.focus();
  }

  /**
   * Controls the parked Chrome from the app's live view: one click/scroll/key/text into the tab the picture shows,
   * then a short burst of captures so the picture follows. Refused while a generation job drives that profile,
   * so a person's click cannot derail it.
   */
  async sendInput(id: string, raw: unknown): Promise<void> {
    this.must(id);
    const input = parseLiveInput(raw);
    if (!input) throw new StudioError("Thao tác không hợp lệ", "invalid");
    if (this.queue.view().active[id]) throw new StudioError("Hồ sơ đang chạy việc tạo — đợi xong (hoặc tạm dừng hàng đợi) rồi hãy điều khiển", "busy");
    const s = this.live(id);
    await s.input(input);
    this.captureBurst(id);
  }

  private captureBurst(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    rt.burstUntil = this.now() + LIVE_BURST_MS;
    if (rt.burstTimer) return;
    const step = () => {
      rt.burstTimer = null;
      if (this.shuttingDown || rt.state !== "running" || !rt.session) return;
      const next = () => {
        if (this.now() < rt.burstUntil && !rt.burstTimer) {
          rt.burstTimer = setTimeout(step, LIVE_FRAME_MS);
          rt.burstTimer.unref?.();
        }
      };
      if (rt.capturing) return next();
      rt.capturing = true;
      this.inFlight++;
      void this.captureOne(id, rt).finally(() => {
        rt.capturing = false;
        this.inFlight--;
        next();
      });
    };
    rt.burstTimer = setTimeout(step, LIVE_FIRST_FRAME_MS);
    rt.burstTimer.unref?.();
  }

  /** An upload button clicked from the live view: the app's own picker, then the files go into that input. */
  private async onFileChooser(id: string, s: ChromeSession, req: FileChooserRequest) {
    const rt = this.runtimes.get(id);
    if (!rt || rt.session !== s || this.queue.view().active[id]) return; // a running job answers its own uploads
    const pick = this.deps.pickFiles;
    if (!pick) return;
    try {
      const name = this.deps.store.get(id)?.name ?? "hồ sơ";
      const files = await pick({ multiple: req.multiple, title: `Chọn tệp để tải lên (${name})` });
      if (!files.length || rt.session !== s) return;
      await s.setFiles(req, files);
      this.log("info", "live view upload answered", { id, files: files.length });
      this.captureBurst(id);
    } catch (e) {
      this.log("warn", "live view upload failed", { id, error: errMsg(e) });
    }
  }

  /** Puts a controlled Chrome window back off the screen; the app keeps capturing it. */
  async parkChrome(id: string): Promise<void> {
    this.must(id);
    const rt = this.runtime(id);
    if (rt.state === "running" && rt.plain) throw new StudioError("Chrome thường (đang đăng nhập) không cất vào app được — đăng nhập xong rồi bấm Xong", "plain");
    const s = this.live(id);
    const displays = this.displays();
    if (!displays.length) throw new StudioError("Không đọc được kích thước màn hình", "unsupported");
    if (this.deps.setProfileHidden) await this.setHidden(s, true);
    else await s.setBounds(parkRect(displays));
    rt.parked = true;
    this.taskbar(id, rt, true);
    rt.lastFrameAt = 0;
    this.publish();
  }

  /**
   * "Kiểm danh tính": fresh proxy check through the profile's forwarder, then a throw-away background tab in its
   * controlled Chrome on an IP-echo page (same pages the proxy check uses) for the IP websites see, the page's clock
   * and languages, and WebRTC candidates. Never touches the Flow tab; IPs are masked in the report.
   */
  async checkIdentity(id: string): Promise<IdentityReport> {
    const rec = this.must(id);
    const rt = this.runtime(id);
    if (rt.state === "running" && rt.plain) throw new StudioError("Chrome thường không gắn điều khiển — đăng nhập xong bấm Xong, mở để làm việc rồi kiểm", "plain");
    const s = this.live(id);
    const proxied = !!this.deps.store.secret(id);
    let exit: ProxyCheck | null = null;
    if (proxied) {
      exit = await this.checkProxy({ profileId: id }).catch((e: unknown) => ({ ok: false, checkedAt: this.now(), error: errMsg(e) }));
    }
    const applied = this.deps.store.get(id)?.network.applied ?? rec.network.applied ?? null;
    let probe: IdentityProbe | null = null;
    for (const ep of IP_ENDPOINTS) {
      const raw = await s.probeInBackgroundTab(`https://${ep.host}${ep.path}`, identityProbeScript(applied?.timezone ?? null)).catch((e: unknown) => {
        this.log("warn", "identity probe failed", { id, host: ep.host, error: errMsg(e) });
        return null;
      });
      const parsed = parseIdentityProbe(raw, (text) => ep.parse(JSON.parse(text)));
      if (parsed) probe = probe ?? parsed;
      if (parsed?.ip) {
        probe = parsed;
        break;
      }
    }
    if (!probe) throw new StudioError("Không đọc được trang kiểm trong Chrome — thử lại sau ít phút", "unavailable");
    const report = assessIdentity(id, { proxied, exit, applied }, probe, this.now());
    this.log("info", "identity checked", { id, overall: report.overall, rows: report.rows.map((r) => `${r.key}:${r.status}`).join(",") });
    return report;
  }

  private async setHidden(session: ChromeSession, hide: boolean) {
    if (!session.pid || session.hasExited || !(await this.deps.setProfileHidden?.(session.pid, hide))) {
      throw new StudioError("Không thể thay đổi trạng thái cửa sổ Chrome trên macOS", "unsupported");
    }
  }

  /** Parked Chrome has no taskbar button; it gets it back when brought out. Never fails the caller. */
  private taskbar(id: string, rt: Runtime, hide: boolean) {
    const pid = rt.session?.pid;
    if (!pid || !this.deps.setTaskbarHidden) return;
    this.deps.setTaskbarHidden(pid, hide).then(
      (n) => this.log("info", hide ? "chrome taskbar hidden" : "chrome taskbar shown", { id, windows: n }),
      (e) => this.log("warn", "could not change chrome taskbar button", { id, error: errMsg(e) }),
    );
  }

  private displays(): Rect[] {
    const all = this.deps.getDisplays?.() ?? [];
    if (all.length) return all;
    const area = this.deps.getWorkArea?.();
    return area ? [area] : [];
  }

  /**
   * After a controlled launch: park the window (Chrome may clamp --window-position), or rescue one that would
   * otherwise stay off-screen. Failing to move a window never fails the launch.
   */
  private async placeWindow(id: string, rt: Runtime, s: ChromeSession, park: boolean) {
    const displays = this.displays();
    rt.parked = false;
    if (!displays.length) return;
    try {
      const before = await s.windowBounds();
      if (park) {
        if (this.deps.setProfileHidden) await this.setHidden(s, true);
        else if (!before || !isOffScreen(before, displays)) await s.setBounds(parkRect(displays));
        rt.parked = true;
        this.taskbar(id, rt, true);
        this.log("info", "chrome parked", { id, atLaunch: !!before && isOffScreen(before, displays) });
      } else if (before && before.state === "normal" && isOffScreen(before, displays)) {
        await s.setBounds(centeredRect(this.deps.getWorkArea?.() ?? displays[0]!));
        this.log("info", "chrome window brought back on screen", { id });
      }
    } catch (e) {
      this.log("warn", "could not place chrome window", { id, park, error: errMsg(e) });
    }
  }

  async openUrl(id: string, url: string, opts?: { newTab?: boolean }): Promise<void> {
    if (!isSafeStartUrl(url)) throw new StudioError("Chỉ mở được địa chỉ http/https", "invalid", { url: "Địa chỉ cần bắt đầu bằng https://" });
    await this.live(id).openUrl(url, !!opts?.newTab);
    this.runtime(id).lastFrameAt = 0;
  }

  async activateTab(id: string, tabId: string): Promise<void> {
    await this.live(id).activateTab(tabId);
    this.runtime(id).lastFrameAt = 0;
  }

  async closeTab(id: string, tabId: string): Promise<void> {
    const s = this.live(id);
    if (this.runtime(id).tabs.length <= 1) throw new StudioError("Đây là tab cuối — dùng Đóng Chrome nếu muốn tắt hẳn", "last_tab");
    await s.closeTab(tabId);
  }

  async refreshSession(id: string): Promise<SessionState> {
    const rec = this.must(id);
    const rt = this.runtime(id);
    if (rt.state === "starting" || rt.state === "stopping") return rec.session.state;
    if (rt.state !== "running" || !rt.session) return this.sessionFromDisk(id, rt.plain ? 1 : 3);
    let state: SessionState;
    try {
      state = classifySession(await rt.session.cookieNames());
    } catch (e) {
      this.log("warn", "session check failed", { id, error: errMsg(e) });
      state = "unknown";
    }
    rt.lastSessionCheck = this.now();
    this.deps.store.setSession(id, state, this.now());
    this.publish();
    return state;
  }

  /**
   * Session from the cookie names Chrome saved on disk. Chrome (Windows) locks the store while it runs and its
   * helper processes may hold it a moment after the window closes, so a few spaced tries are made; when the
   * store still cannot be read, the previous state is kept rather than guessed.
   */
  private async sessionFromDisk(id: string, attempts: number): Promise<SessionState> {
    const read = this.deps.readCookies ?? (async (dir: string) => readCookieNames(dir, this.now()));
    const dir = this.profileDir(id);
    for (let i = 0; i < attempts; i++) {
      if (i) await new Promise((r) => setTimeout(r, 600 * i));
      const rec = this.deps.store.get(id);
      if (!rec) return "unknown";
      const rt = this.runtimes.get(id);
      if (rt?.session || rt?.state === "starting") return rec.session.state; // a launch took over meanwhile
      try {
        const cookies = await read(dir);
        const state = classifySession(cookies ?? []);
        this.deps.store.setSession(id, state, this.now());
        this.log("info", "session read from disk", { id, state, cookies: cookies?.length ?? 0 });
        this.publish();
        return state;
      } catch (e) {
        if (i === attempts - 1) this.log("warn", "session store not readable", { id, error: errMsg(e) });
      }
    }
    return this.deps.store.get(id)?.session.state ?? "unknown";
  }

  private scheduleSessionCheck(id: string, delay: number) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    if (rt.sessionTimer) clearTimeout(rt.sessionTimer);
    rt.sessionTimer = setTimeout(() => {
      rt.sessionTimer = null;
      void this.refreshSession(id).catch(() => {});
    }, delay);
    rt.sessionTimer.unref?.();
  }

  // ───────────────────────── frames ─────────────────────────

  getFrame(id: string): Frame | null {
    return this.frames.get(id) ?? null;
  }

  setLiveFocus(id: string | null) {
    this.focusId = id && UUID.test(id) ? id : null;
    if (this.focusId) {
      const rt = this.runtimes.get(this.focusId);
      if (rt) rt.lastFrameAt = 0;
    }
  }

  private tick() {
    if (this.shuttingDown) return;
    const t = this.now();
    for (const [id, rt] of this.runtimes) {
      if (rt.state !== "running") continue;
      if (!rt.session) {
        if (rt.plain) this.maybeCheckHealth(id, rt, t); // the proxy is watched in plain mode too
        continue;
      }
      if (t - rt.lastSessionCheck > SESSION_RECHECK_MS && !rt.sessionTimer) {
        rt.lastSessionCheck = t;
        void this.refreshSession(id).catch(() => {});
      }
      this.maybeCheckHealth(id, rt, t);
      if (this.maybeCloseIdle(id, rt, t)) continue;
      if (rt.capturing || this.inFlight >= MAX_CAPTURES_IN_FLIGHT) continue;
      const every = id === this.focusId ? 1000 : this.settings.thumbIntervalSec * 1000;
      if (every <= 0 || t - rt.lastFrameAt < every - 150) continue;
      rt.capturing = true;
      this.inFlight++;
      void this.captureOne(id, rt).finally(() => {
        rt.capturing = false;
        this.inFlight--;
      });
    }
  }

  /**
   * AC-RES-02/03: a controlled Chrome with nothing to do is closed — shortly after its profile's last job, or
   * after the idle time when nobody used it. Busy = a job running or due on it, someone watching it in the app,
   * a window the person brought out, or live-view input in the last minute.
   */
  private maybeCloseIdle(id: string, rt: Runtime, t: number): boolean {
    if (!rt.session || rt.plain || rt.mode !== "control") return false;
    const q = this.queue.view();
    const held = !!q.holds[id];
    const busy =
      !!q.active[id] ||
      (!held && this.deps.store.queuedJobs().some((j) => j.profileId === id || j.pool.includes(id))) ||
      this.focusId === id ||
      (this.settings.parkChrome && !rt.parked) ||
      rt.burstUntil > t - 60_000;
    if (busy) {
      rt.idleSince = null;
      return false;
    }
    rt.idleSince ??= t;
    const reason = chromeCloseReason({ now: t, idleSince: rt.idleSince, worked: rt.worked, holdSec: this.settings.chromeHoldSec, idleMin: this.settings.chromeIdleMin });
    if (!reason) return false;
    const s = rt.session;
    rt.token++;
    rt.idleSince = null;
    rt.state = "stopping";
    this.publish();
    this.log("info", "chrome closed", { id, reason, idleSec: Math.round((t - (rt.startedAt ?? t)) / 1000) });
    void s
      .stop()
      .catch(() => {})
      .then(() => {
        if (rt.state === "stopping") {
          rt.state = "stopped";
          this.publish();
        }
      });
    return true;
  }

  /**
   * Proxy health while Chrome runs: when the forwarder has seen new failures (or the last check was bad),
   * re-check through the same forwarder so the card turns red — or green again — without user action.
   */
  private maybeCheckHealth(id: string, rt: Runtime, t: number) {
    const fwd = rt.forwarder;
    if (!fwd || rt.healthBusy || t - rt.healthAt < (this.deps.healthEveryMs ?? 30_000)) return;
    const failed = fwd.stats().failed;
    const lastBad = this.deps.store.get(id)?.lastCheck?.ok === false;
    if (failed <= rt.seenFailures && !lastBad) return;
    rt.healthAt = t;
    rt.seenFailures = failed;
    rt.healthBusy = true;
    void this.deps
      .checkVia(fwd.port)
      .then((check) => {
        if (rt.forwarder !== fwd) return;
        this.deps.store.setLastCheck(id, check);
        if (!check.ok) this.log("warn", "proxy unhealthy while running", { id, error: check.error });
        this.publish();
        return this.followExit(id, rt, check);
      })
      .catch(() => {})
      .finally(() => {
        rt.healthBusy = false;
      });
  }

  /**
   * A rotating proxy can come back from a re-check in another zone: move the running Chrome's clock with it
   * (languages are a Chrome setting and follow on the next launch).
   */
  private async followExit(id: string, rt: Runtime, check: ProxyCheck): Promise<void> {
    const rec = this.deps.store.get(id);
    const s = rt.session;
    if (!rec || !s || !rt.identity || !check.ok || rec.network.prefs.timezone.mode !== "proxy") return;
    const net = resolveNetwork(rec.network.prefs, { hasProxy: true, check });
    if (!net.ok || !net.value.timezone || net.value.timezone === rt.identity.timezone) return;
    const before = rt.identity.timezone;
    const n = await s.setEmulation({ timezoneId: net.value.timezone }).catch(() => 0);
    if (rt.session !== s) return;
    rt.identity = { ...rt.identity, timezone: net.value.timezone };
    // Keep the launch-time country so the card can warn when the proxy drifted to another one.
    this.deps.store.setNetworkApplied(id, { ...rt.identity, at: this.now(), countryCode: rec.network.applied?.countryCode ?? check.countryCode });
    this.log("warn", "proxy exit moved to another time zone; running Chrome followed", { id, from: before, to: net.value.timezone, targets: n });
    this.publish();
  }

  async tileWindows(): Promise<number> {
    const area = this.deps.getWorkArea?.();
    if (!area) throw new StudioError("Không đọc được kích thước màn hình", "unsupported");
    const running = this.deps.store
      .list()
      .filter((r) => this.runtimes.get(r.id)?.state === "running" && this.runtimes.get(r.id)?.session)
      .map((r) => this.runtimes.get(r.id)!.session!);
    if (!running.length) {
      const plain = [...this.runtimes.values()].some((rt) => rt.state === "running" && rt.plain);
      throw new StudioError(plain ? "Chrome thường (đang đăng nhập) không xếp được từ app — chỉ xếp Chrome mở để làm việc" : "Chưa có Chrome nào đang mở để xếp", "stopped");
    }
    const rects = tileLayout(running.length, area);
    const results = await Promise.allSettled(running.map(async (s, i) => {
      if (this.deps.setProfileHidden) await this.setHidden(s, false);
      await s.setBounds(rects[i]!);
    }));
    for (const [rid, rt] of this.runtimes) {
      if (!rt.session || !running.includes(rt.session)) continue;
      if (this.deps.setProfileHidden && results[running.indexOf(rt.session)]?.status !== "fulfilled") continue;
      if (rt.parked) this.taskbar(rid, rt, false);
      rt.parked = false;
    }
    this.publish();
    return results.filter((r) => r.status === "fulfilled").length;
  }

  private async captureOne(id: string, rt: Runtime) {
    const s = rt.session;
    if (!s) return;
    try {
      if (this.now() - rt.lastActiveCheck > 2000) {
        rt.lastActiveCheck = this.now();
        await s.refreshActive();
      }
      const f = await s.capture(id === this.focusId ? 1280 : 800);
      rt.lastFrameAt = this.now();
      if (!f || rt.session !== s) return;
      const frame: Frame = { profileId: id, tabId: f.tabId, src: `data:image/jpeg;base64,${f.data}`, at: this.now(), width: f.width, height: f.height };
      this.frames.set(id, frame);
      this.emit("frame", frame);
    } catch {
      // Minimised/occluded windows may not paint; keep the last frame and try again next interval.
      rt.lastFrameAt = this.now();
    }
  }

  // ───────────────────────── generation queue ─────────────────────────

  libraryDir(): string {
    return this.settings.libraryDir ?? this.deps.defaultLibraryDir ?? path.join(this.deps.dataDir, "library");
  }

  private jobViews(): JobView[] {
    return this.jobViewsFor(this.deps.store.listJobs(this.jobWindow));
  }

  /** The snapshot's jobs: the newest `jobWindow` plus every queued/running one, and whether older ones exist. */
  private jobsPart(): { jobs: JobView[]; jobsMore: boolean } {
    const jobs = this.jobViews();
    return { jobs, jobsMore: this.deps.store.countJobs() > jobs.length };
  }

  /** "Tải thêm từ máy": 200 more of the older jobs in the snapshot (history beyond the newest 400). */
  async loadOlderJobs(): Promise<void> {
    const next = nextJobWindow(this.jobWindow);
    if (next === this.jobWindow) return;
    this.jobWindow = next;
    this.log("info", "job window", { size: next });
    this.publish();
  }

  /** One job as the UI/API sees it (null when unknown). */
  jobView(id: string): JobView | null {
    const j = UUID.test(id) ? this.deps.store.getJob(id) : null;
    return j ? (this.jobViewsFor([j])[0] ?? null) : null;
  }

  jobViewsFor(jobs: JobRecord[]): JobView[] {
    const outputs = this.deps.store.outputsFor(jobs.map((j) => j.id));
    const byJob = new Map<string, OutputRecord[]>();
    for (const o of outputs) byJob.set(o.jobId, [...(byJob.get(o.jobId) ?? []), o]);
    const keyNames = new Map<string, string>();
    if (jobs.some((j) => j.owner !== "ui")) for (const k of this.deps.store.listApiKeys()) keyNames.set(k.id, k.name);
    return jobs.map((j) => {
      const outs = byJob.get(j.id) ?? [];
      const keyId = keyIdOfOwner(j.owner);
      return {
        id: j.id,
        batchId: j.batchId,
        profileId: j.profileId,
        pool: j.pool,
        pinned: j.pinned,
        spec: j.spec,
        status: j.status,
        stage: j.stage,
        note: j.note,
        error: j.error,
        errorCode: j.errorCode,
        estimate: j.estimate,
        price: j.price,
        charged: j.charged,
        creditsAfter: j.creditsAfter,
        attempts: j.attempts,
        createdAt: j.createdAt,
        startedAt: j.startedAt,
        submittedAt: j.submittedAt,
        finishedAt: j.finishedAt,
        outputs: outs
          .filter((o) => o.deletedAt === null)
          .map((o) => ({
            id: o.id,
            index: o.index,
            kind: o.kind,
            name: path.basename(o.file),
            bytes: o.bytes,
            // ?v= changes when "Tải lại từ Flow" saves the file again, so the window does not keep a cached miss.
            url: `fsmedia://output/${o.id}?v=${o.createdAt}${o.originalFile ? `-${o.sha256.slice(0, 8)}` : ""}`,
            favorite: o.favorite === true,
            variant: o.variant ?? "original",
            width: o.width ?? null,
            height: o.height ?? null,
            durationMs: o.durationMs ?? null,
            followUps: followUpsFor({ status: j.status, spec: j.spec, flow: j.flow }, { index: o.index, kind: o.kind }),
            inFlow: !!j.flow?.projectId && !!j.profileId,
            ...(o.logoState ? { logo: { state: o.logoState, note: o.logoNote ?? null, hasOriginal: !!o.originalFile } } : {}),
          })),
        expected: j.flow?.outputs.length ?? j.spec.count,
        resumable: !!j.flow && outs.length < j.flow.outputs.length,
        uncertain: j.pressedAt !== null && !j.flow && j.status !== "queued" && j.status !== "running",
        paidRetry: (j.status === "failed" || j.status === "cancelled") && !!j.flow && j.flow.outputs.length > 0 && outs.length >= j.flow.outputs.length,
        parentOutputId: j.parentOutputId,
        origin: j.origin,
        ownerLabel: keyId ? (keyNames.get(keyId) ?? "khoá đã xoá") : null,
        ...(j.spec.mode === "character_sync" ? { characterIds: j.spec.characters ?? [] } : {}),
      };
    });
  }

  async addJobs(input: BatchInput & { origin?: "studio" | "batch" | undefined }): Promise<JobView[]> {
    return this.queueJobsNow(input);
  }

  /**
   * Validates and queues one turn synchronously (no await between the API's idempotency check and the insert).
   * `meta` = an API key sending it: the jobs belong to that key and carry its idempotency key.
   */
  queueJobsNow(input: BatchInput & { origin?: JobOrigin | undefined }, meta?: ApiJobMeta): JobView[] {
    const known = new Set(this.deps.store.list().map((p) => p.id));
    const missing = input.profileIds.find((id) => !known.has(id));
    if (missing) throw new StudioError("Có hồ sơ đã chọn không còn tồn tại", "not_found");
    const plan = planBatch(input);
    if (!plan.ok) throw new StudioError(plan.error, "invalid", { [plan.field]: plan.error });
    for (const j of plan.jobs) {
      for (const t of [j.spec.startImage, j.spec.endImage, ...(j.spec.refImages ?? [])]) {
        if (t && !this.deps.store.getAsset(t)) throw new StudioError("Ảnh đầu vào chưa được chọn lại trên máy này", "invalid", { images: "Chọn lại ảnh" });
      }
      for (const c of j.spec.characters ?? []) {
        const rec = this.deps.store.getCharacter(c);
        if (!rec || rec.deletedAt !== null) throw new StudioError("Có nhân vật đã bị xoá — bỏ @ của nhân vật đó", "invalid", { characters: "Nhân vật không còn" });
      }
      if (j.spec.mode === "video_edit") {
        const v = j.spec.editVideo ? this.deps.store.getAsset(j.spec.editVideo) : null;
        if (!v || v.kind !== "video") throw new StudioError("Chọn lại video cần sửa", "invalid", { editVideo: "Chọn lại video" });
        const fits = checkEditVideo({ name: v.name, bytes: v.bytes, durationMs: v.durationMs ?? null });
        if (!fits.ok) throw new StudioError(fits.error, "invalid", { editVideo: fits.error });
        if (v.rightsConfirmedAt == null) throw new StudioError("Tick “Tôi có quyền dùng video này” trước khi gửi", "invalid", { editVideo: "Chưa xác nhận quyền" });
      }
    }
    const origin = meta?.origin ?? input.origin ?? "batch";
    const ids = this.queue.add(plan.jobs.map((j) => ({ ...j, estimate: estimateCredits(j.spec), origin, ...(meta ? { owner: meta.owner, idempotencyKey: meta.idempotencyKey, requestHash: meta.requestHash } : {}) })));
    this.log("info", "jobs added", { count: ids.length, profiles: input.profileIds.length, distribute: input.distribute, mode: input.base.mode, model: input.base.model });
    return this.jobViewsFor(ids.map((id) => this.deps.store.getJob(id)!));
  }

  /**
   * Queues a 1080p copy of a finished Veo video on the profile that made it (Flow keeps the video in that
   * account). Asking again for the same video returns the existing request; a failed one is retried.
   */
  async upscaleOutput(jobId: string, index: number): Promise<JobView> {
    return this.jobView(this.queueUpscaleNow(jobId, index).id)!;
  }

  /** Synchronous core of upscaleOutput; `created` = false when an existing request of the same owner came back. */
  queueUpscaleNow(jobId: string, index: number, meta?: ApiJobMeta): { id: string; created: boolean } {
    const { store } = this.deps;
    const job = store.getJob(jobId);
    if (!job) throw new StudioError("Không tìm thấy việc", "not_found");
    const out = store.outputsFor([jobId]).find((o) => o.index === index);
    if (!out) throw new StudioError("Không thấy video này trong thư viện", "not_found");
    const owner = meta?.owner ?? "ui";
    const prior = findUpscale(store.listJobs(5000).filter((j) => j.owner === owner), jobId, index);
    if (prior) {
      if (prior.status === "failed") this.queue.retry(prior.id);
      return { id: prior.id, created: false };
    }
    const plan = planUpscale({ id: job.id, status: job.status, spec: job.spec, flow: job.flow }, { index, kind: out.kind });
    if (!plan.ok) throw new StudioError(plan.error, "invalid");
    const profileId = job.profileId;
    if (!profileId || !store.get(profileId)) throw new StudioError("Hồ sơ đã tạo video này không còn trong app", "not_found");
    const [id] = this.queue.add([{ profileId, pool: [profileId], pinned: true, spec: plan.spec, estimate: estimateCredits(plan.spec), parentOutputId: out.id, ...metaFields(meta) }]);
    this.log("info", "upscale queued", { job: id, source: jobId, index, profile: profileId });
    return { id: id!, created: true };
  }

  /**
   * Queues an extend (Veo, inside the same Flow scene) or a prompt edit (Omni) of a finished video on the
   * profile that made it — Flow keeps the source in that account. The new job points back at the library item
   * it came from. Each call is a new paid job: the screen disables its button while the call is in flight.
   */
  async followUpOutput(jobId: string, index: number, input: FollowUpInput): Promise<JobView> {
    return this.jobView(this.queueFollowUpNow(jobId, index, input).id)!;
  }

  queueFollowUpNow(jobId: string, index: number, input: FollowUpInput, meta?: ApiJobMeta): { id: string; created: true } {
    const { store } = this.deps;
    const job = store.getJob(jobId);
    if (!job) throw new StudioError("Không tìm thấy việc", "not_found");
    const out = store.outputsFor([jobId]).find((o) => o.index === index);
    if (!out) throw new StudioError("Không thấy video này trong thư viện", "not_found");
    const ref = { id: job.id, status: job.status, spec: job.spec, flow: job.flow };
    const plan = input.kind === "extend" ? planExtend(ref, { index, kind: out.kind }, input.prompt) : planEdit(ref, { index, kind: out.kind }, input.prompt);
    if (!plan.ok) throw new StudioError(plan.error, "invalid", { prompt: plan.error });
    const profileId = job.profileId;
    if (!profileId || !store.get(profileId)) throw new StudioError("Hồ sơ đã tạo video này không còn trong app", "not_found");
    const [id] = this.queue.add([{ profileId, pool: [profileId], pinned: true, spec: plan.spec, estimate: estimateCredits(plan.spec), parentOutputId: out.id, ...metaFields(meta) }]);
    this.log("info", `${input.kind} queued`, { job: id, source: jobId, index, profile: profileId });
    return { id: id!, created: true };
  }

  /**
   * Opens a library item where it lives in Flow, in the Chrome of the profile that made it (parked as usual;
   * the app's viewer shows the tab). Refused while a job drives that profile, so the job's tab is never disturbed.
   */
  async openOutputInFlow(outputId: string): Promise<{ profileId: string }> {
    const { store } = this.deps;
    const out = UUID.test(outputId) ? store.getOutput(outputId) : null;
    const job = out ? store.getJob(out.jobId) : null;
    if (!out || !job) throw new StudioError("Không thấy kết quả này trong thư viện", "not_found");
    const profileId = job.profileId;
    if (!job.flow || !profileId || !store.get(profileId)) throw new StudioError("Không còn biết kết quả này nằm ở hồ sơ/dự án Flow nào", "not_found");
    if (this.queue.view().active[profileId]) throw new StudioError("Hồ sơ đang chạy việc — mở trong Flow sau khi việc xong", "busy");
    const url = flowItemUrl(job.flow, out.index);
    const rt = this.runtimes.get(profileId);
    if (rt?.state === "running" && rt.session && !rt.plain) await this.openUrl(profileId, url, { newTab: true });
    else await this.startChrome(profileId, { url });
    this.log("info", "output opened in flow", { output: outputId, profile: profileId });
    return { profileId };
  }

  /** Marks a library item as a favourite (kept in the local store, so it survives restarts). */
  async setOutputFavorite(outputId: string, favorite: boolean): Promise<void> {
    const out = this.deps.store.getOutput(outputId);
    if (!out || out.deletedAt !== null) throw new StudioError("Không thấy kết quả này trong thư viện", "not_found");
    this.deps.store.setOutputFavorite(outputId, favorite);
    this.publish();
  }

  /**
   * Removes library items from this machine: their files are deleted and they leave the library. Flow is not
   * touched (the video stays in the profile's Flow project), and the record stays so follow-ups keep their link.
   */
  async deleteOutputs(outputIds: string[]): Promise<void> {
    const { store } = this.deps;
    const now = Date.now();
    for (const id of outputIds) {
      const out = store.getOutput(id);
      if (!out || out.deletedAt !== null) continue;
      const st = await fs.lstat(out.file).catch(() => null);
      // Only a plain file the app saved is removed; anything else at that path is left alone.
      if (st?.isFile()) await fs.rm(out.file, { force: true });
      if (out.originalFile) {
        const ost = await fs.lstat(out.originalFile).catch(() => null);
        if (ost?.isFile()) await fs.rm(out.originalFile, { force: true });
      }
      store.markOutputDeleted(id, now);
      this.log("info", "output removed from machine", { output: id, job: out.jobId });
    }
    this.publish();
  }



  async cancelJob(id: string): Promise<void> {
    this.queue.cancel(id);
  }

  async retryJob(id: string, opts?: { force?: boolean }): Promise<void> {
    this.queue.retry(id, !!opts?.force);
  }

  async removeJobs(ids: string[]): Promise<void> {
    this.queue.remove(ids);
  }

  async setQueuePaused(paused: boolean): Promise<void> {
    this.queue.setPaused(paused);
  }

  async releaseHold(profileId: string): Promise<void> {
    this.must(profileId);
    this.queue.releaseHold(profileId);
  }

  /** Copies picked images into the app's asset folder (token = content hash, so the same image is one asset). */
  async stageImages(files: string[]): Promise<AssetView[]> {
    const dir = path.join(this.deps.dataDir, "assets");
    await fs.mkdir(dir, { recursive: true });
    const out: AssetView[] = [];
    for (const file of files.slice(0, 20)) {
      const st = await fs.stat(file).catch(() => null);
      if (!st?.isFile()) throw new StudioError(`Không đọc được ảnh ${path.basename(file)}`, "invalid");
      if (st.size > IMAGE_UPLOAD_MAX_BYTES) throw new StudioError(`Ảnh ${path.basename(file)} lớn hơn 20 MB`, "invalid");
      const data = await fs.readFile(file);
      const kind = sniffMedia(new Uint8Array(data.subarray(0, 32)));
      if (!kind || kind.kind !== "image") throw new StudioError(`${path.basename(file)} không phải ảnh JPG/PNG/WebP`, "invalid");
      const token = createHash("sha256").update(data).digest("hex").slice(0, 32);
      const dest = path.join(dir, `${token}.${kind.ext}`);
      if (!fsSync.existsSync(dest)) await fs.writeFile(dest, data);
      const name = path.basename(file).slice(0, 120);
      this.deps.store.upsertAsset({ token, name, file: dest, bytes: data.length, createdAt: this.now() });
      out.push({ token, name, bytes: data.length, url: `fsmedia://asset/${token}` });
    }
    return out;
  }

  /** Stores image bytes as an asset (token = content hash): picked files, library images, captured frames. */
  private async stageBytes(name: string, data: Uint8Array, source: AssetSource): Promise<AssetView> {
    if (data.length > IMAGE_UPLOAD_MAX_BYTES) throw new StudioError(`Ảnh ${name} lớn hơn 20 MB`, "invalid");
    const kind = sniffMedia(data.subarray(0, 32));
    if (!kind || kind.kind !== "image") throw new StudioError(`${name} không phải ảnh JPG/PNG/WebP`, "invalid");
    const dir = path.join(this.deps.dataDir, "assets");
    await fs.mkdir(dir, { recursive: true });
    const token = createHash("sha256").update(data).digest("hex").slice(0, 32);
    const dest = path.join(dir, `${token}.${kind.ext}`);
    if (!fsSync.existsSync(dest)) await fs.writeFile(dest, data);
    const clean = path.basename(name).replace(/[\u0000-\u001f]/g, "").slice(0, 120) || `anh.${kind.ext}`;
    this.deps.store.upsertAsset({ token, name: clean, file: dest, bytes: data.length, createdAt: this.now(), kind: "image", mime: kind.mime, source });
    return { token, name: clean, bytes: data.length, url: `fsmedia://asset/${token}` };
  }

  /** The last frame of a video, captured by the renderer for "Dùng làm khung đầu" (AC-STU-09). */
  async stageImageData(name: string, data: Uint8Array): Promise<AssetView> {
    return this.stageBytes(name, data, "frame");
  }

  /** A library image used as a start frame or ingredient: the same bytes become an input asset. */
  async outputAsAsset(outputId: string): Promise<AssetView> {
    const out = UUID.test(outputId) ? this.deps.store.getOutput(outputId) : null;
    if (!out || out.deletedAt !== null) throw new StudioError("Không thấy kết quả này trong thư viện", "not_found");
    if (out.kind !== "image") throw new StudioError("Chỉ ảnh mới dùng trực tiếp được; với video app lấy khung cuối", "invalid");
    const data = await fs.readFile(out.file).catch(() => null);
    if (!data) throw new StudioError("Tệp không còn trên máy — tải lại từ Flow trước", "not_found");
    return this.stageBytes(path.basename(out.file), new Uint8Array(data), "output");
  }

  /** A video picked for "Sửa video": checked (format, ≤ 1 GB), its length read from the header, then staged. */
  async stageVideo(file: string, opts: { name?: string; source?: AssetSource } = {}): Promise<VideoAssetView> {
    const name = path.basename(opts.name ?? file).replace(/[\u0000-\u001f]/g, "").slice(0, 120);
    const ext = path.extname(opts.name ?? file).slice(1).toLowerCase();
    if (!(EDIT_VIDEO_EXTS as readonly string[]).includes(ext)) throw new StudioError(`Flow chỉ nhận video MP4/MOV/AVI/WMV (tệp này là .${ext || "?"})`, "invalid");
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) throw new StudioError(`Không đọc được ${name}`, "invalid");
    if (st.size > EDIT_VIDEO_MAX_BYTES) throw new StudioError("Video tối đa 1 GB", "invalid");
    const durationMs = await probeVideoDuration(file).catch(() => null);
    const hash = createHash("sha256");
    await new Promise<void>((resolve, reject) => {
      fsSync.createReadStream(file).on("data", (c) => hash.update(c)).on("end", () => resolve()).on("error", reject);
    });
    const token = hash.digest("hex").slice(0, 32);
    const dir = path.join(this.deps.dataDir, "assets");
    await fs.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${token}.${ext}`);
    if (!fsSync.existsSync(dest)) await fs.copyFile(file, dest);
    this.deps.store.upsertAsset({ token, name, file: dest, bytes: st.size, createdAt: this.now(), kind: "video", mime: ext === "mp4" ? "video/mp4" : `video/${ext}`, durationMs, source: opts.source ?? "picked" });
    const rec = this.deps.store.getAsset(token);
    return { token, name, bytes: st.size, url: `fsmedia://asset/${token}`, durationMs, rightsConfirmed: rec?.rightsConfirmedAt != null };
  }

  async confirmAssetRights(token: string): Promise<void> {
    const a = this.deps.store.getAsset(token);
    if (!a || a.kind !== "video") throw new StudioError("Chọn lại video", "not_found");
    this.deps.store.confirmAssetRights(token, this.now());
    this.log("info", "video rights confirmed", { asset: token.slice(0, 8) });
  }

  /** An image an API key uploaded: staged like any picked image and owned by that key (AC-API-07). */
  async stageApiImage(owner: string, name: string, data: Uint8Array): Promise<AssetView> {
    const a = await this.stageBytes(name, data, "api");
    this.deps.store.addAssetOwner(a.token, owner, this.now());
    return a;
  }

  /** A video an API key uploaded with `X-Rights-Confirmed: true` (checked by the API before the body is read). */
  async stageApiVideo(owner: string, name: string, file: string): Promise<VideoAssetView> {
    const v = await this.stageVideo(file, { name, source: "api" });
    this.deps.store.confirmAssetRights(v.token, this.now());
    this.deps.store.addAssetOwner(v.token, owner, this.now());
    this.log("info", "api video staged", { asset: v.token.slice(0, 8), bytes: v.bytes });
    return { ...v, rightsConfirmed: true };
  }

  /** "Tải lại từ Flow" for a library item whose file is gone from disk (AC-LIB-02): download only, 0 credit. */
  async redownloadOutput(outputId: string): Promise<JobView> {
    const { store } = this.deps;
    const out = UUID.test(outputId) ? store.getOutput(outputId) : null;
    const job = out ? store.getJob(out.jobId) : null;
    if (!out || !job) throw new StudioError("Không thấy kết quả này trong thư viện", "not_found");
    if (fsSync.existsSync(out.file) && out.deletedAt === null) throw new StudioError("Tệp vẫn còn trên máy", "invalid");
    if (!job.flow?.outputs.some((o) => o.mediaId === out.mediaId) || !job.profileId || !store.get(job.profileId)) throw new StudioError("App không còn biết mục này nằm ở đâu trong Flow", "not_found");
    store.markOutputDeleted(out.id, this.now());
    this.queue.redownload(job.id);
    this.log("info", "output redownload queued", { output: out.id, job: job.id, profile: job.profileId });
    return this.jobViews().find((v) => v.id === job.id)!;
  }

  // ───────────────────────── characters ─────────────────────────

  async saveCharacter(input: CharacterInput, id?: string): Promise<CharacterView> {
    const { store } = this.deps;
    const cur = id ? store.getCharacter(id) : null;
    if (id && (!cur || cur.deletedAt !== null)) throw new StudioError("Không tìm thấy nhân vật", "not_found");
    const v = validateCharacter(input, store.listCharacters(), id);
    if (!v.ok) throw new StudioError(Object.values(v.errors)[0] ?? "Thông tin chưa hợp lệ", "invalid", v.errors as Record<string, string>);
    const portrait = store.getAsset(v.value.portrait!);
    if (!portrait || (portrait.kind ?? "image") !== "image") throw new StudioError("Chọn lại ảnh chân dung", "invalid", { portrait: "Chọn lại ảnh chân dung" });
    if (v.value.body) {
      const body = store.getAsset(v.value.body);
      if (!body || (body.kind ?? "image") !== "image") throw new StudioError("Chọn lại ảnh toàn thân", "invalid", { body: "Chọn lại ảnh toàn thân" });
    }
    const t = this.now();
    const rec = { id: cur?.id ?? `c-${randomUUID()}`, name: v.value.name, personality: v.value.personality, portrait: v.value.portrait!, body: v.value.body, voice: v.value.voice, contentHash: characterHash(v.value), createdAt: cur?.createdAt ?? t, updatedAt: t };
    store.saveCharacter(rec);
    this.log("info", cur ? "character updated" : "character created", { character: rec.id, changed: cur ? cur.contentHash !== rec.contentHash : true });
    this.publish();
    return this.characterViews().find((c) => c.id === rec.id)!;
  }

  async deleteCharacter(id: string): Promise<void> {
    const c = this.deps.store.getCharacter(id);
    if (!c || c.deletedAt !== null) throw new StudioError("Không tìm thấy nhân vật", "not_found");
    this.deps.store.deleteCharacter(id, this.now());
    this.log("info", "character deleted", { character: id });
    this.publish();
  }

  /** "Đồng bộ lên hồ sơ" (AC-CHR-08): one 0-credit build job per profile, under the usual concurrency limit. */
  /**
   * "Nghe thử" a preset voice (AC-VOI-04): played from this machine once fetched; the first time, Flow's public
   * sample is fetched through a profile's network (0 credit, Flow is not opened) and kept for every later preview.
   */
  async previewVoice(voiceId: string): Promise<VoicePreview> {
    const v = voiceById(voiceId);
    if (!v) throw new StudioError("Không có bản nghe thử cho giọng này", "invalid");
    const key = voicePreviewKey(v.id);
    const have = this.deps.store.getVoicePreview(key);
    if (have && fsSync.existsSync(have)) return { voiceId: v.id, url: `fsmedia://voice/${v.id}`, cached: true };
    const pending = this.voiceFetches.get(key);
    if (pending) return pending;
    const p = this.fetchVoice(v.id, key).finally(() => this.voiceFetches.delete(key));
    this.voiceFetches.set(key, p);
    return p;
  }

  private async fetchVoice(voiceId: string, key: string): Promise<VoicePreview> {
    const { store } = this.deps;
    const route = voicePreviewRoute(store.list().map((r) => ({ id: r.id, hasProxy: !!store.secret(r.id), forwarderUp: !!this.runtimes.get(r.id)?.forwarder })));
    if (!route.length) throw new StudioError("Thêm ít nhất một hồ sơ để nghe thử — bản nghe thử được tải qua mạng của hồ sơ", "no_profile");
    const dir = path.join(this.deps.dataDir, "voices");
    const fetcher = this.deps.fetchVoiceSample ?? fetchVoiceSample;
    let last: unknown = null;
    // Two attempts at most: a second profile only when the first one's network failed.
    for (const r of route.slice(0, 2)) {
      let temp: Forwarder | null = null;
      try {
        let port: number | null = null;
        if (r.hasProxy) {
          const up = this.runtimes.get(r.id)?.forwarder;
          if (up) port = up.port;
          else {
            temp = await this.deps.startForwarder(store.secret(r.id)!);
            port = temp.port;
          }
        }
        const got = await fetcher(voiceId, dir, { proxyPort: port });
        store.putVoicePreview(key, got.file, this.now());
        this.log("info", "voice sample saved", { voice: voiceId, profile: r.id, bytes: got.bytes });
        return { voiceId, url: `fsmedia://voice/${voiceId}`, cached: false };
      } catch (e) {
        last = e;
        this.log("warn", "voice sample failed", { voice: voiceId, profile: r.id, error: errMsg(e) });
      } finally {
        await temp?.close().catch(() => {});
      }
    }
    throw new StudioError(`Chưa tải được bản nghe thử: ${errMsg(last)}`, "network");
  }

  async syncCharacters(characterIds: string[], profileIds: string[]): Promise<JobView[]> {
    const { store } = this.deps;
    for (const c of characterIds) {
      const rec = store.getCharacter(c);
      if (!rec || rec.deletedAt !== null) throw new StudioError("Không tìm thấy nhân vật", "not_found");
    }
    for (const p of profileIds) if (!store.get(p)) throw new StudioError("Có hồ sơ đã chọn không còn tồn tại", "not_found");
    const plan = planSync(characterIds, profileIds);
    if (!plan.ok) throw new StudioError(plan.error, "invalid");
    const ids = this.queue.add(plan.jobs.map((j) => ({ ...j, estimate: 0, origin: "sync" as const })));
    this.log("info", "character sync queued", { characters: characterIds.length, profiles: profileIds.length });
    const want = new Set(ids);
    return this.jobViews().filter((j) => want.has(j.id));
  }

  /** File behind an fsmedia:// URL; null when unknown. Only files the app saved or staged are reachable. */
  mediaFile(kind: string, id: string): string | null {
    if (kind === "asset" && /^[0-9a-f]{32}$/.test(id)) return this.deps.store.getAsset(id)?.file ?? null;
    if (kind === "voice") return voiceById(id) ? this.deps.store.getVoicePreview(voicePreviewKey(id)) : null;
    if (kind === "output" && UUID.test(id)) {
      const o = this.deps.store.getOutput(id);
      return o && o.deletedAt === null ? o.file : null;
    }
    return null;
  }

  outputFile(id: string): string {
    const f = this.mediaFile("output", id);
    if (!f || !fsSync.existsSync(f)) throw new StudioError("Tệp kết quả không còn trong thư viện", "not_found");
    return f;
  }

  /** The kept original (logo included) of a cleaned video. */
  originalFile(id: string): string {
    const o = UUID.test(id) ? this.deps.store.getOutput(id) : null;
    const f = o && o.deletedAt === null ? o.originalFile : null;
    if (!f || !fsSync.existsSync(f)) throw new StudioError("Không còn bản gốc của video này trên máy", "not_found");
    return f;
  }

  /** "Xoá logo" on one saved video, whatever the setting (original kept). */
  cleanOutputLogo(id: string): void {
    const o = UUID.test(id) ? this.deps.store.getOutput(id) : null;
    if (!o || o.deletedAt !== null) throw new StudioError("Không thấy kết quả này trong thư viện", "not_found");
    if (o.originalFile) throw new StudioError("Kết quả này đã được xoá logo", "invalid");
    if (!this.logo.available) throw new StudioError("Bản app này chưa có bộ xoá logo", "unavailable");
    this.logo.enqueue(id, { enabled: true, force: true });
  }

  /** Counts for the API's status endpoint — store counts only, no snapshot (AC-API-13, AC-API-14). */
  apiStatus() {
    const now = this.now();
    const q = this.queue.view();
    const counts = this.deps.store.jobCounts();
    let ready = 0;
    let signedIn = 0;
    let credits = 0;
    let known = 0;
    const profiles = this.deps.store.list();
    for (const p of profiles) {
      if (p.session.state === "signed_in") signedIn++;
      const r = this.queueReadiness(p.id);
      if (!q.holds[p.id] && (r.ok || r.canStart)) ready++;
      const c = usableCredits(p.flow, now);
      if (c !== null) {
        credits += c;
        known++;
      }
    }
    return {
      profiles: { total: profiles.length, signedIn, ready, held: Object.keys(q.holds).filter((id) => profiles.some((p) => p.id === id)).length, generating: Object.keys(q.active).length },
      queue: { paused: q.paused, queued: counts.queued, running: counts.running },
      credits: { total: credits, profilesKnown: known },
    };
  }

  /** API keys' daily credit caps for the scheduler (what their jobs took today plus what is running). */
  private ownerCaps(): Record<string, OwnerCap> {
    const out: Record<string, OwnerCap> = {};
    const since = localDayStart(this.now());
    for (const k of this.deps.store.listApiKeys()) {
      if (k.revokedAt !== null || k.dailyCap <= 0) continue;
      const owner = `key:${k.id}`;
      const c = this.deps.store.ownerCommittedSince(owner, since);
      out[owner] = { name: k.name, cap: k.dailyCap, spent: c.submitted + c.running };
    }
    return out;
  }

  private queueReadiness(id: string): Readiness {
    const rec = this.deps.store.get(id);
    if (!rec) return { ok: false, reason: "Hồ sơ không còn", canStart: false };
    const rt = this.runtimes.get(id);
    const state = rt?.state ?? "stopped";
    if (rec.session.state === "signed_out") return { ok: false, reason: "Chưa đăng nhập Google", canStart: false };
    if (state === "running" && rt?.plain) return { ok: false, reason: "Đang mở Chrome thường để đăng nhập — bấm Xong để app dùng hồ sơ", canStart: false };
    if (state === "running" && rt?.session) return { ok: true };
    if (state === "starting" || state === "stopping") return { ok: false, reason: "Chrome đang mở/đóng", canStart: false };
    if (!this.chrome().found) return { ok: false, reason: "Chưa tìm thấy Google Chrome", canStart: false };
    return { ok: false, reason: "Chrome của hồ sơ đang tắt", canStart: true };
  }

  private async startForQueue(id: string): Promise<void> {
    await this.startChrome(id, { mode: "control", url: FLOW_HOME, queue: true });
    const rt = this.runtimes.get(id);
    if (!rt || rt.state !== "running" || !rt.session) throw new StudioError(rt?.error ?? "Chrome chưa mở được", "chrome");
  }

  private async workTab(id: string): Promise<TabControl> {
    const s = this.live(id);
    this.runtime(id).worked = true;
    const ch = await s.workTab((u) => u.startsWith("https://flow.google.com/"), FLOW_HOME);
    const tab = new TabControl(ch);
    tab.setBehavior(behaviorFor(id));
    return tab;
  }

  // ───────────────────────── settings & lifecycle ─────────────────────────

  async updateSettings(patch: Partial<Settings>): Promise<Settings> {
    // The API server and remote access are switched only through setApiServer/setRemote (they must bind first).
    const { apiEnabled: _e, apiPort: _p, remoteMode: _m, remoteHostname: _h, remotePort: _r, ...rest } = patch;
    this.settings = sanitizeSettings({ ...rest, apiEnabled: this.settings.apiEnabled, apiPort: this.settings.apiPort, remoteMode: this.settings.remoteMode, remoteHostname: this.settings.remoteHostname, remotePort: this.settings.remotePort }, this.settings);
    this.deps.store.saveSettings(this.settings);
    this.chromeCache = null;
    this.publish();
    return { ...this.settings };
  }

  /** Test/self-test hook: process id of a profile's Chrome. Never exposed over IPC. */
  debugPid(id: string): number | null {
    const rt = this.runtimes.get(id);
    return rt?.session?.pid ?? rt?.plain?.pid ?? null;
  }

  /** Self-test only. A forced kill must not pass the graceful shutdown check. */
  debugWatchExit(id: string, listener: (exit: ChromeExit) => void) {
    const rt = this.runtimes.get(id);
    (rt?.session ?? rt?.plain)?.once("exit", listener);
  }

  /** Test/self-test hook: cookie names/hosts saved on disk for a profile. Never exposed over IPC. */
  async debugCookieNames(id: string): Promise<CookieLike[] | null> {
    const read = this.deps.readCookies ?? (async (dir: string) => readCookieNames(dir, this.now()));
    return read(this.profileDir(id));
  }

  /** Test/self-test hook: evaluates in the active tab's isolated world. Never exposed over IPC. */
  async debugEvaluate(id: string, expression: string): Promise<unknown> {
    return this.runtimes.get(id)?.session?.debugEvaluate(expression) ?? null;
  }

  debugForwarderPort(id: string): number | null {
    return this.runtimes.get(id)?.forwarder?.port ?? null;
  }

  runningCount(): number {
    return [...this.runtimes.values()].filter((r) => r.state === "running" || r.state === "starting").length;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.logo.stop();
    await this.api.stop().catch(() => {});
    await this.queue.shutdown().catch(() => {});
    if (this.timer) clearInterval(this.timer);
    if (this.publishTimer) clearTimeout(this.publishTimer);
    await Promise.allSettled(
      [...this.runtimes.values()].map(async (rt) => {
        rt.token++;
        if (rt.sessionTimer) clearTimeout(rt.sessionTimer);
        if (rt.burstTimer) clearTimeout(rt.burstTimer);
        await rt.session?.stop(4000).catch(() => {});
        await rt.plain?.stop(6000).catch(() => {});
        await rt.forwarder?.close().catch(() => {});
      }),
    );
    for (const fwd of [...this.fwdKept, ...this.fwdLeases.keys()]) await fwd.close().catch(() => {});
    this.fwdKept.clear();
    this.fwdLeases.clear();
  }
}

function sessionRelevantChange(before: TabInfo[], after: TabInfo[]): boolean {
  const key = (tabs: TabInfo[]) =>
    tabs
      .map((t) => {
        try {
          const h = new URL(t.url).host;
          return SESSION_HOSTS.test(h) ? `${h}${new URL(t.url).pathname}` : "";
        } catch {
          return "";
        }
      })
      .filter(Boolean)
      .sort()
      .join("|");
  return key(before) !== key(after);
}

/** An API key sending jobs: they belong to it and carry its idempotency key (spec §5.8). */
export interface ApiJobMeta {
  owner: string;
  idempotencyKey: string;
  requestHash: string;
  origin: "api" | "mcp";
}

function metaFields(meta: ApiJobMeta | undefined) {
  return meta ? { owner: meta.owner, idempotencyKey: meta.idempotencyKey, requestHash: meta.requestHash, origin: meta.origin } : {};
}
