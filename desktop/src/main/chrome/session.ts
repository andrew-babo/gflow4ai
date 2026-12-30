/**
 * One running Chrome for one profile, controlled over the CDP pipe.
 *
 * Deliberately light-touch so the page cannot tell it is being watched:
 * no Runtime.enable / Page.enable on pages, no injected scripts in the page world.
 * Tab visibility is read from an isolated world; screenshots and cookie names come from the browser.
 *
 * Time zone (network identity): when the profile needs one, the browser auto-attaches to every page,
 * iframe and worker *paused before its first script* (`waitForDebuggerOnStart`), applies
 * `Emulation.setTimezoneOverride`, then lets it run. Chrome keeps it across cross-site navigations of a tab.
 * The override is held per renderer process by one tab: when that tab closes or navigates away, Chrome drops
 * it for the other tabs of that process, so it is re-applied to every target on each tab close/crash/URL change.
 * On macOS, Chrome takes its display language from the OS despite --lang, so pages also need the profile's
 * Intl locale. Only the Emulation and Target domains are used for watching; when the person controls
 * a tab from the app's live view, their clicks/keys go in through the Input domain, and a click briefly turns on
 * the Page domain's file-chooser interception (off again a moment later).
 */
import { EventEmitter } from "node:events";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { TabInfo } from "../../../../src/studio/api";
import { editCommand, LIVE_KEYS, MOD, toViewport, type LiveInput } from "../../../../src/studio/domain/liveInput";
import { CdpError, CdpPipe, type CdpEvent } from "./cdpPipe";
import type { TabChannel } from "./tab";

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface ChromeExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** true when we asked Chrome to close (stop/shutdown). */
  requested: boolean;
}

export interface CapturedFrame {
  tabId: string;
  /** base64 JPEG */
  data: string;
  width: number;
  height: number;
}

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
}

const HIDDEN_URL = /^(devtools|chrome-extension|chrome-untrusted):/;
const isTab = (t: TargetInfo) => t.type === "page" && !HIDDEN_URL.test(t.url);

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface Emulation {
  timezoneId: string;
  locale?: string;
}

export interface ChromeSessionOptions {
  chromePath: string;
  args: string[];
  spawn: SpawnFn;
  startTimeoutMs?: number;
  /** Time zone every page and worker sees; null = leave the machine's. */
  emulation?: Emulation | null | undefined;
  /** Page to open once emulation is in place (Chrome itself was started on about:blank). */
  initialUrl?: string | undefined;
  /** Extra environment for Chrome (Linux reads its display language from LANGUAGE). */
  env?: Record<string, string> | undefined;
}

/** Target types that run page script and therefore get the time zone. */
const EMULATED = new Set(["page", "iframe", "worker", "shared_worker", "service_worker"]);
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

export class EmulationError extends Error {}

/** A page asked for files while the person was controlling it from the app (the native dialog would open off-screen). */
export interface FileChooserRequest {
  tabId: string;
  backendNodeId: number;
  multiple: boolean;
}

/** How long a click from the live view keeps file-chooser interception on before the Page domain is switched off again. */
const CHOOSER_ARM_MS = 2500;

export class ChromeSession extends EventEmitter {
  private proc: ChildProcess | null = null;
  private cdp: CdpPipe | null = null;
  private readonly tabs = new Map<string, TargetInfo>();
  private order: string[] = [];
  private activeId: string | null = null;
  private readonly sessions = new Map<string, Promise<string>>();
  private readonly worlds = new Map<string, number>();
  private stopRequested = false;
  private exited: ChromeExit | null = null;
  private exitWaiters: ((e: ChromeExit) => void)[] = [];
  private stderrTail = "";
  private emulation: Emulation | null;
  /** Auto-attached sessions (pages, iframes, workers) → target type, for live re-application. */
  private readonly attachedSessions = new Map<string, string>();
  private readonly attaching = new Set<Promise<void>>();
  private readonly emulatedTabs = new Set<string>();
  private readonly emulationErrors = new Map<string, string>();
  private emulationMisses = 0;
  private reapplyTimer: ReturnType<typeof setTimeout> | null = null;
  private reapplies = 0;
  /** CSS viewport of each tab at its last capture: live-view pointer fractions map onto it. */
  private readonly viewports = new Map<string, { width: number; height: number }>();
  /** Page sessions with file-chooser interception armed by a live-view click → tab id + disarm timer. */
  private readonly choosers = new Map<string, { tabId: string; timer: ReturnType<typeof setTimeout> | null }>();

  constructor(private readonly opts: ChromeSessionOptions) {
    super();
    const e = opts.emulation;
    this.emulation = e?.timezoneId || e?.locale ? { ...e } : null;
  }

  /** How often the override was re-applied after tab lifecycle changes (diagnostics/tests). */
  get reapplyCount(): number {
    return this.reapplies;
  }

  /** Pages/workers where an override could not be applied (diagnostics only). */
  get emulationMissCount(): number {
    return this.emulationMisses;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get hasExited(): boolean {
    return this.exited !== null;
  }

  /** Last lines Chrome printed — for the local log only, never shown raw to the UI. */
  get diagnostics(): string {
    return this.stderrTail;
  }

  async start(): Promise<void> {
    const proc = this.opts.spawn(this.opts.chromePath, this.opts.args, {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      windowsHide: false,
      detached: false,
      ...(this.opts.env ? { env: { ...process.env, ...this.opts.env } } : {}),
    });
    this.proc = proc;
    proc.stdio[2]?.on("data", (c: Buffer) => {
      this.stderrTail = (this.stderrTail + c.toString("utf8")).slice(-4000);
    });
    const exitP = new Promise<ChromeExit>((resolve) => {
      proc.once("exit", (code, signal) => {
        this.exited = { code, signal, requested: this.stopRequested };
        this.cdp?.dispose(new CdpError("Chrome đã thoát"));
        resolve(this.exited);
        for (const w of this.exitWaiters.splice(0)) w(this.exited);
        this.emit("exit", this.exited);
      });
    });
    const spawnError = new Promise<never>((_, reject) => {
      proc.once("error", (e) => reject(new Error(`Không chạy được Chrome: ${e.message}`)));
    });

    const write = proc.stdio[3] as Writable | null | undefined;
    const read = proc.stdio[4] as Readable | null | undefined;
    if (!write || !read) {
      proc.kill();
      throw new Error("Chrome không mở kênh điều khiển");
    }
    const cdp = new CdpPipe(write, read);
    this.cdp = cdp;
    cdp.on("event", (e: CdpEvent) => this.onEvent(e));

    const timeout = this.opts.startTimeoutMs ?? 30_000;
    const ready = (async () => {
      await cdp.send("Browser.getVersion", {}, undefined, timeout);
      if (this.emulation) await cdp.send("Target.setAutoAttach", AUTO_ATTACH);
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      const { targetInfos } = await cdp.send<{ targetInfos: TargetInfo[] }>("Target.getTargets");
      for (const t of targetInfos) if (isTab(t)) this.upsert(t);
      this.activeId = this.order[0] ?? null;
      if (this.emulation) await this.emulateExistingTabs();
      if (this.opts.initialUrl) await this.openInitial(this.opts.initialUrl);
    })();
    await Promise.race([
      ready,
      spawnError,
      exitP.then((e) => {
        throw new Error(`Chrome thoát ngay khi mở (mã ${e.code ?? e.signal ?? "?"}) — có thể hồ sơ đang được một Chrome khác dùng`);
      }),
    ]).catch((e) => {
      if (!this.exited) proc.kill();
      throw e;
    });
    this.emit("tabs");
  }

  /**
   * Tabs that existed before auto-attach (the start page, tabs Chrome restored) were not paused:
   * attach them now, apply the override, and reload restored web pages so their scripts start again
   * with the right clock. A page that refuses the override stops the launch (fail closed).
   */
  private async emulateExistingTabs(): Promise<void> {
    await this.settleAttaching();
    for (const id of [...this.order]) {
      if (this.emulatedTabs.has(id)) continue;
      const sessionId = await this.attach(id).catch(() => null);
      if (!sessionId) continue; // tab closed meanwhile
      const err = await this.applyEmulation(sessionId);
      if (err) this.emulationErrors.set(id, err);
      else this.emulatedTabs.add(id);
    }
    const failed = [...this.emulationErrors.values()][0];
    if (failed) throw new EmulationError(`Chrome không nhận múi giờ của hồ sơ (${failed}) — em chưa mở để không lộ giờ thật`);
    for (const id of this.order) {
      const t = this.tabs.get(id);
      if (!t || !/^https?:/.test(t.url)) continue;
      const sessionId = await this.attach(id).catch(() => null);
      if (sessionId) await this.cdp?.send("Page.reload", {}, sessionId, 8000).catch(() => {});
    }
  }

  private async openInitial(url: string): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    const first = this.order.find((id) => this.tabs.get(id)?.url === "about:blank") ?? this.order[0];
    if (!first) {
      const { targetId } = await this.createTab(url);
      this.activeId = targetId;
      return;
    }
    const sessionId = await this.attach(first);
    await cdp.send("Page.navigate", { url }, sessionId);
    this.activeId = first;
  }

  private async settleAttaching(): Promise<void> {
    for (let i = 0; i < 5 && this.attaching.size; i++) await Promise.allSettled([...this.attaching]);
  }

  /** Returns an error message, or null when the override is in place. */
  private async applyEmulation(sessionId: string): Promise<string | null> {
    const cdp = this.cdp;
    const em = this.emulation;
    if (!cdp || !em) return null;
    try {
      if (em.timezoneId) await cdp.send("Emulation.setTimezoneOverride", { timezoneId: em.timezoneId }, sessionId, 4000);
      if (em.locale && (this.attachedSessions.get(sessionId) ?? "page") === "page") {
        await cdp.send("Emulation.setLocaleOverride", { locale: em.locale }, sessionId, 4000);
      }
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** Coalesced re-application to every live target (see the class comment for why). */
  private scheduleReapply() {
    if (!this.emulation || this.reapplyTimer || this.exited) return;
    this.reapplyTimer = setTimeout(() => {
      this.reapplyTimer = null;
      this.reapplies++;
      for (const [sid, type] of this.attachedSessions) if (EMULATED.has(type)) void this.applyEmulation(sid);
    }, 0);
  }

  private async onAttached(sessionId: string, info: TargetInfo, waiting: boolean): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) return;
    try {
      if (!this.emulation) return;
      this.attachedSessions.set(sessionId, info.type);
      if (info.type === "page" && !this.sessions.has(info.targetId)) this.sessions.set(info.targetId, Promise.resolve(sessionId));
      if (EMULATED.has(info.type)) {
        const err = await this.applyEmulation(sessionId);
        if (info.type === "page") {
          if (err) this.emulationErrors.set(info.targetId, err);
          else {
            this.emulatedTabs.add(info.targetId);
            this.emulationErrors.delete(info.targetId);
          }
        }
        if (err) {
          this.emulationMisses++;
          this.emit("emulation-miss", { type: info.type, error: err });
        }
      }
      // Cross-site iframes and dedicated workers attach to their page's session, also paused.
      if (info.type === "page" || info.type === "iframe") await cdp.send("Target.setAutoAttach", AUTO_ATTACH, sessionId, 4000).catch(() => {});
    } finally {
      if (waiting) await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId, 4000).catch(() => {});
    }
  }

  /** Changes the time zone of a running Chrome (e.g. a rotating proxy's exit moved to another zone). */
  async setEmulation(next: Emulation): Promise<number> {
    if (!this.cdp || !this.emulation) return 0;
    this.emulation = { ...this.emulation, ...next };
    let ok = 0;
    await Promise.all(
      [...this.attachedSessions].map(async ([sid, type]) => {
        if (EMULATED.has(type) && (await this.applyEmulation(sid)) === null) ok++;
      }),
    );
    return ok;
  }

  /** Self-test hook: evaluates in the active tab's isolated world (never the page's own world). */
  async debugEvaluate(expression: string): Promise<unknown> {
    const id = this.activeId ?? this.order[0];
    return id ? this.evaluateIsolated(id, expression) : null;
  }

  /**
   * The tab Flow jobs are driven in: the first tab whose URL matches, else a new tab opened on `url`
   * (with a time zone override it starts paused and gets the override first, like every tab).
   */
  async workTab(match: (url: string) => boolean, url: string): Promise<TabChannel> {
    const cdp = this.cdp;
    if (!cdp || this.exited) throw new Error("Chrome chưa sẵn sàng");
    let id = this.order.find((t) => match(this.tabs.get(t)?.url ?? ""));
    if (!id) {
      const r = await this.createTab(url);
      id = r.targetId;
      this.activeId = id;
      this.emit("tabs");
    }
    if (this.emulation) await this.settleAttaching();
    const targetId = id;
    const sessionId = await this.attach(targetId);
    const tabs = this.tabs;
    const isExited = () => this.exited !== null;
    return {
      targetId,
      platform: process.platform,
      send: (method, params = {}, timeoutMs) => cdp.send(method, params, sessionId, timeoutMs),
      sendBrowser: (method, params = {}, timeoutMs) => cdp.send(method, params, undefined, timeoutMs),
      onEvent(cb) {
        const h = (e: CdpEvent) => {
          if (e.sessionId === sessionId) cb(e.method, e.params ?? {});
        };
        cdp.on("event", h);
        return () => {
          cdp.off("event", h);
        };
      },
      get closed() {
        return isExited() || !tabs.has(targetId);
      },
    };
  }

  listTabs(): TabInfo[] {
    return this.order.flatMap((id) => {
      const t = this.tabs.get(id);
      return t ? [{ id, title: t.title || titleFromUrl(t.url), url: t.url, active: id === this.activeId }] : [];
    });
  }

  /** Re-reads which tab is visible (cheap; isolated world, no page-world script). */
  async refreshActive(): Promise<void> {
    if (this.order.length <= 1) {
      const only = this.order[0] ?? null;
      if (only !== this.activeId) {
        this.activeId = only;
        this.emit("tabs");
      }
      return;
    }
    const visible: string[] = [];
    await Promise.all(
      this.order.map(async (id) => {
        const v = await this.evaluateIsolated(id, "document.visibilityState").catch(() => null);
        if (v === "visible") visible.push(id);
      }),
    );
    if (visible.length && (!this.activeId || !visible.includes(this.activeId))) {
      this.activeId = visible[0] ?? this.activeId;
      this.emit("tabs");
    }
  }

  async capture(maxWidth = 960, quality = 62): Promise<CapturedFrame | null> {
    const tabId = this.activeId ?? this.order[0];
    if (!tabId || !this.cdp) return null;
    const sessionId = await this.attach(tabId);
    const m = await this.cdp.send<{ cssVisualViewport?: { pageX: number; pageY: number; clientWidth: number; clientHeight: number } }>(
      "Page.getLayoutMetrics",
      {},
      sessionId,
      8000,
    );
    const vv = m.cssVisualViewport;
    if (!vv || vv.clientWidth < 1 || vv.clientHeight < 1) return null;
    const scale = Math.min(1, maxWidth / vv.clientWidth);
    this.viewports.set(tabId, { width: vv.clientWidth, height: vv.clientHeight });
    const { data } = await this.cdp.send<{ data: string }>(
      "Page.captureScreenshot",
      {
        format: "jpeg",
        quality,
        optimizeForSpeed: true,
        captureBeyondViewport: false,
        fromSurface: true,
        clip: { x: vv.pageX, y: vv.pageY, width: vv.clientWidth, height: vv.clientHeight, scale },
      },
      sessionId,
      8000,
    );
    return { tabId, data, width: Math.round(vv.clientWidth * scale), height: Math.round(vv.clientHeight * scale) };
  }

  /**
   * One input from the app's live view into the tab it shows (see domain/liveInput): pointer fractions become CSS
   * pixels of that tab's viewport; keys are an allowlist; text is inserted as text. A left press briefly arms
   * file-chooser interception so an upload button opens the app's picker instead of a dialog nobody can see.
   */
  async input(ev: LiveInput): Promise<void> {
    const cdp = this.cdp;
    if (!cdp) throw new Error("Chrome chưa sẵn sàng");
    if (!this.tabs.has(ev.tabId)) throw new Error("Tab này đã đóng — chọn lại tab");
    const sessionId = await this.attach(ev.tabId);
    const send = (method: string, params: Record<string, unknown>) => cdp.send(method, params, sessionId, 5000);
    if (ev.kind === "text") {
      await send("Input.insertText", { text: ev.text });
      return;
    }
    if (ev.kind === "key") {
      const [code, vk, typed] = LIVE_KEYS[ev.key];
      const command = editCommand(ev.key, ev.modifiers);
      const text = typed && !(ev.modifiers & (MOD.ctrl | MOD.meta | MOD.alt)) ? typed : "";
      const key = ev.key.length === 1 && ev.modifiers & MOD.shift ? ev.key.toUpperCase() : ev.key;
      const base = { key, code, windowsVirtualKeyCode: vk, ...(process.platform === "darwin" ? {} : { nativeVirtualKeyCode: vk }), modifiers: ev.modifiers };
      await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...base, ...(text ? { text, unmodifiedText: text } : {}), ...(command ? { commands: [command] } : {}) });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
      return;
    }
    let vp = this.viewports.get(ev.tabId);
    if (!vp) {
      const m = await cdp.send<{ cssVisualViewport?: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics", {}, sessionId, 5000);
      const v = m.cssVisualViewport;
      if (!v || v.clientWidth < 1 || v.clientHeight < 1) throw new Error("Chưa đọc được kích thước trang");
      vp = { width: v.clientWidth, height: v.clientHeight };
      this.viewports.set(ev.tabId, vp);
    }
    const { x, y } = toViewport(ev.x, ev.y, vp);
    if (ev.kind === "wheel") {
      await send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: ev.dx, deltaY: ev.dy, modifiers: ev.modifiers });
      return;
    }
    if (ev.action === "down" && ev.button === "left") await this.armChooser(ev.tabId, sessionId);
    const type = ev.action === "move" ? "mouseMoved" : ev.action === "down" ? "mousePressed" : "mouseReleased";
    const button = ev.action === "move" && !ev.buttons ? "none" : ev.button;
    await send("Input.dispatchMouseEvent", { type, x, y, button, buttons: ev.buttons, clickCount: ev.clicks, modifiers: ev.modifiers });
    if (ev.action === "up") this.scheduleDisarm(sessionId);
  }

  /** Answers a FileChooserRequest; an empty list leaves the page's input unchanged. */
  async setFiles(req: FileChooserRequest, files: string[]): Promise<void> {
    const cdp = this.cdp;
    if (!cdp || !files.length || !this.tabs.has(req.tabId)) return;
    const sessionId = await this.attach(req.tabId);
    await cdp.send("DOM.setFileInputFiles", { files, backendNodeId: req.backendNodeId }, sessionId, 10_000);
  }

  private async armChooser(tabId: string, sessionId: string) {
    const cdp = this.cdp;
    if (!cdp) return;
    const armed = this.choosers.get(sessionId);
    if (armed) {
      if (armed.timer) clearTimeout(armed.timer);
      armed.timer = null;
      return;
    }
    this.choosers.set(sessionId, { tabId, timer: null });
    try {
      await cdp.send("Page.enable", {}, sessionId, 4000);
      await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sessionId, 4000);
    } catch {
      this.choosers.delete(sessionId); // the click still goes through; an upload would open Chrome's own dialog
    }
  }

  private scheduleDisarm(sessionId: string) {
    const armed = this.choosers.get(sessionId);
    if (!armed) return;
    if (armed.timer) clearTimeout(armed.timer);
    armed.timer = setTimeout(() => void this.disarm(sessionId), CHOOSER_ARM_MS);
    armed.timer.unref?.();
  }

  private async disarm(sessionId: string) {
    const armed = this.choosers.get(sessionId);
    if (!armed) return;
    if (armed.timer) clearTimeout(armed.timer);
    this.choosers.delete(sessionId);
    const cdp = this.cdp;
    if (!cdp || cdp.closed) return;
    await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, sessionId, 4000).catch(() => {});
    await cdp.send("Page.disable", {}, sessionId, 4000).catch(() => {});
  }

  /** Cookie names + domains only; values never leave this method. */
  async cookieNames(): Promise<{ name: string; domain: string }[]> {
    if (!this.cdp) return [];
    const { cookies } = await this.cdp.send<{ cookies: { name: string; domain: string }[] }>("Storage.getCookies", {});
    return cookies.map((c) => ({ name: c.name, domain: c.domain }));
  }

  async activateTab(tabId: string): Promise<void> {
    if (!this.tabs.has(tabId)) throw new Error("Tab không còn mở");
    await this.cdp?.send("Target.activateTarget", { targetId: tabId });
    this.activeId = tabId;
    this.emit("tabs");
  }

  async closeTab(tabId: string): Promise<void> {
    if (!this.tabs.has(tabId)) return;
    await this.cdp?.send("Target.closeTarget", { targetId: tabId });
  }

  /** On macOS a new renderer must receive its locale before the first navigation. */
  private async createTab(url: string, background = false): Promise<{ targetId: string }> {
    const cdp = this.cdp;
    if (!cdp) throw new Error("Chrome chưa sẵn sàng");
    const defer = !!this.emulation?.locale && url !== "about:blank";
    const target = await cdp.send<{ targetId: string }>("Target.createTarget", {
      url: defer ? "about:blank" : url, ...(background ? { background } : {}),
    });
    if (defer) {
      try {
        await this.settleAttaching();
        const sid = await this.attach(target.targetId);
        if (!this.emulatedTabs.has(target.targetId)) {
          const err = await this.applyEmulation(sid);
          if (err) throw new EmulationError(err);
        }
        await cdp.send("Page.navigate", { url }, sid);
      } catch (error) {
        await cdp.send("Target.closeTarget", target).catch(() => {});
        throw error;
      }
    }
    return target;
  }

  async openUrl(url: string, newTab: boolean): Promise<void> {
    if (!this.cdp) throw new Error("Chrome chưa sẵn sàng");
    const current = this.activeId ?? this.order[0];
    if (newTab || !current) {
      const { targetId } = await this.createTab(url);
      this.activeId = targetId;
      this.emit("tabs");
      return;
    }
    const sessionId = await this.attach(current);
    await this.cdp.send("Page.navigate", { url }, sessionId);
    await this.cdp.send("Target.activateTarget", { targetId: current });
  }

  /**
   * Opens `url` in a background tab (the active tab and any Flow job stay untouched), waits for it to load, runs
   * `expression` in that tab's isolated world and always closes the tab again.
   */
  async probeInBackgroundTab(url: string, expression: string, timeoutMs = 20_000): Promise<unknown> {
    const cdp = this.cdp;
    if (!cdp) throw new Error("Chrome chưa sẵn sàng");
    const { targetId } = await this.createTab(url, true);
    try {
      const deadline = Date.now() + timeoutMs;
      let ready = false;
      while (!ready && Date.now() < deadline) {
        const st = await this.evaluateIsolated(targetId, "location.href === 'about:blank' ? 'blank' : document.readyState").catch(() => null);
        ready = st === "complete";
        if (!ready) await wait(300);
      }
      if (!ready) return null;
      return await this.evaluateIsolated(targetId, expression);
    } finally {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
      this.worlds.delete(targetId);
    }
  }

  /**
   * The window of the active tab. A tab can close between Chrome's event and this call (the active id is then
   * stale), so the other known tabs are tried before giving up.
   */
  private async windowOf(): Promise<{ targetId: string; windowId: number; bounds: { left?: number; top?: number; width?: number; height?: number; windowState?: string } } | null> {
    if (!this.cdp) throw new Error("Chrome chưa sẵn sàng");
    const ids = [...new Set([this.activeId, ...this.order].filter((x): x is string => !!x))];
    let last: unknown = null;
    for (const targetId of ids) {
      try {
        const r = await this.cdp.send<{ windowId: number; bounds: { left?: number; top?: number; width?: number; height?: number; windowState?: string } }>("Browser.getWindowForTarget", { targetId });
        return { targetId, ...r };
      } catch (e) {
        last = e;
      }
    }
    if (last) throw last;
    return null;
  }

  /** Brings the real Chrome window to the front for direct use. */
  async focus(platform: NodeJS.Platform = process.platform): Promise<void> {
    const w = await this.windowOf();
    if (!w || !this.cdp) return;
    const { targetId, windowId, bounds } = w;
    if (platform === "win32" && bounds.windowState !== "minimized") {
      // Windows refuses SetForegroundWindow from another process; minimise→restore reliably raises it.
      await this.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } });
      await wait(120);
    }
    if (bounds.windowState === "minimized" || platform === "win32") {
      await this.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: bounds.windowState === "maximized" ? "maximized" : "normal" } });
    }
    await this.cdp.send("Target.activateTarget", { targetId });
  }

  /** Position/size of the window holding the active tab (null when Chrome has no tab yet). */
  async windowBounds(): Promise<{ x: number; y: number; width: number; height: number; state: string } | null> {
    const w = await this.windowOf();
    if (!w) return null;
    const b = w.bounds;
    return { x: b.left ?? 0, y: b.top ?? 0, width: b.width ?? 0, height: b.height ?? 0, state: b.windowState ?? "normal" };
  }

  /** Moves/resizes the window of the active tab (used to tile many profiles over the screen). */
  async setBounds(r: { x: number; y: number; width: number; height: number }): Promise<void> {
    const w = await this.windowOf();
    if (!w || !this.cdp) return;
    const { windowId, bounds } = w;
    if (bounds.windowState && bounds.windowState !== "normal") {
      await this.cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    }
    await this.cdp.send("Browser.setWindowBounds", { windowId, bounds: { left: r.x, top: r.y, width: r.width, height: r.height } });
  }

  /** Graceful close, then kill if Chrome does not exit in time. Resolves once the process is gone. */
  async stop(graceMs = 6000): Promise<ChromeExit> {
    if (this.exited) return this.exited;
    this.stopRequested = true;
    try {
      await this.cdp?.send("Browser.close", {}, undefined, 3000);
    } catch {
      /* fall through to kill */
    }
    if (this.exited) return this.exited;
    if (process.platform !== "darwin") {
      const gone = new Promise<ChromeExit>((r) => this.exitWaiters.push(r));
      const timer = setTimeout(() => this.proc?.kill(), graceMs);
      const e = await gone;
      clearTimeout(timer);
      return e;
    }
    const closed = await this.waitForExit(graceMs);
    if (closed) return closed;
    try { this.proc?.kill("SIGTERM"); } catch { /* already gone */ }
    const terminated = await this.waitForExit(1200);
    if (terminated) return terminated;
    try { this.proc?.kill("SIGKILL"); } catch { /* already gone */ }
    const killed = await this.waitForExit(2000);
    if (killed) return killed;
    throw new Error("Chrome did not exit after forced termination");
  }

  private waitForExit(timeoutMs: number): Promise<ChromeExit | null> {
    if (this.exited) return Promise.resolve(this.exited);
    return new Promise((resolve) => {
      const done = (exit: ChromeExit) => {
        clearTimeout(timer);
        resolve(exit);
      };
      const timer = setTimeout(() => {
        const i = this.exitWaiters.indexOf(done);
        if (i >= 0) this.exitWaiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      this.exitWaiters.push(done);
    });
  }

  private upsert(t: TargetInfo) {
    if (!this.tabs.has(t.targetId)) this.order.push(t.targetId);
    this.tabs.set(t.targetId, t);
  }

  private onEvent(e: CdpEvent) {
    if (e.method === "Target.targetCreated" || e.method === "Target.targetInfoChanged") {
      const t = (e.params as { targetInfo: TargetInfo }).targetInfo;
      if (!t) return;
      if (isTab(t)) {
        const isNew = !this.tabs.has(t.targetId);
        if (!isNew && this.tabs.get(t.targetId)?.url !== t.url) this.scheduleReapply();
        this.upsert(t);
        if (isNew && e.method === "Target.targetCreated") this.activeId = t.targetId;
        this.emit("tabs");
      } else if (this.tabs.has(t.targetId)) {
        this.drop(t.targetId);
      }
    } else if (e.method === "Target.targetCrashed") {
      this.scheduleReapply(); // the tab stays (sad tab); its process, maybe the override holder, is gone
    } else if (e.method === "Target.targetDestroyed") {
      const id = (e.params as { targetId: string }).targetId;
      this.scheduleReapply();
      if (this.tabs.has(id)) this.drop(id);
    } else if (e.method === "Page.fileChooserOpened") {
      const armed = e.sessionId ? this.choosers.get(e.sessionId) : undefined;
      const p = e.params as { backendNodeId?: number; mode?: string };
      if (!armed || !e.sessionId || typeof p.backendNodeId !== "number") return;
      void this.disarm(e.sessionId);
      const req: FileChooserRequest = { tabId: armed.tabId, backendNodeId: p.backendNodeId, multiple: p.mode === "selectMultiple" };
      this.emit("file-chooser", req);
    } else if (e.method === "Target.attachedToTarget") {
      const p = e.params as { sessionId: string; targetInfo: TargetInfo; waitingForDebugger?: boolean };
      if (!p?.sessionId || !p.targetInfo) return;
      const job = this.onAttached(p.sessionId, p.targetInfo, !!p.waitingForDebugger).catch(() => {});
      this.attaching.add(job);
      void job.finally(() => this.attaching.delete(job));
    } else if (e.method === "Target.detachedFromTarget") {
      const p = e.params as { sessionId?: string; targetId?: string };
      if (p.sessionId && this.attachedSessions.delete(p.sessionId)) this.scheduleReapply();
      const sid = p.targetId;
      if (sid) {
        this.sessions.delete(sid);
        this.worlds.delete(sid);
      }
    }
  }

  private drop(id: string) {
    this.tabs.delete(id);
    this.viewports.delete(id);
    for (const [sid, c] of this.choosers) {
      if (c.tabId !== id) continue;
      if (c.timer) clearTimeout(c.timer);
      this.choosers.delete(sid);
    }
    this.emulatedTabs.delete(id);
    this.emulationErrors.delete(id);
    this.order = this.order.filter((x) => x !== id);
    this.sessions.delete(id);
    this.worlds.delete(id);
    if (this.activeId === id) this.activeId = this.order.at(-1) ?? null;
    this.emit("tabs");
  }

  private attach(targetId: string): Promise<string> {
    const cdp = this.cdp;
    if (!cdp) return Promise.reject(new Error("Chrome chưa sẵn sàng"));
    let p = this.sessions.get(targetId);
    if (!p) {
      p = cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }).then((r) => r.sessionId);
      p.catch(() => this.sessions.delete(targetId));
      this.sessions.set(targetId, p);
    }
    return p;
  }

  private async evaluateIsolated(targetId: string, expression: string): Promise<unknown> {
    const cdp = this.cdp;
    if (!cdp) return null;
    const sessionId = await this.attach(targetId);
    const run = async (retry: boolean): Promise<unknown> => {
      let ctx = this.worlds.get(targetId);
      if (ctx === undefined) {
        const r = await cdp.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: targetId, worldName: "fs-observer", grantUniveralAccess: false }, sessionId, 4000);
        ctx = r.executionContextId;
        this.worlds.set(targetId, ctx);
      }
      try {
        const r = await cdp.send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression, contextId: ctx, returnByValue: true, awaitPromise: true, silent: true }, sessionId, 8000);
        return r.result?.value ?? null;
      } catch (e) {
        this.worlds.delete(targetId);
        if (retry) return run(false);
        throw e;
      }
    };
    return run(true);
  }
}

export function titleFromUrl(url: string): string {
  if (url.startsWith("chrome://newtab")) return "Tab mới";
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}
