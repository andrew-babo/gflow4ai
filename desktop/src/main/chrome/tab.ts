/**
 * Driving one Chrome tab for Flow jobs: real mouse/keyboard input, an isolated world for reading the DOM
 * (never the page's own world), Flow's network responses, and the native file chooser.
 * Only the domains a job needs are enabled, and only on this tab: Network while a job runs, Page while a file
 * chooser is armed. The page sees ordinary input events.
 */
import fs from "node:fs";
import path from "node:path";
import { DEFAULT_BEHAVIOR, type BehaviorProfile } from "../../../../src/studio/domain/behavior";

export interface TabChannel {
  readonly targetId: string;
  /** Browser host platform, for native keyboard shortcuts. */
  readonly platform?: NodeJS.Platform;
  /** Command on this tab's session. */
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** Command on the browser (no session). */
  sendBrowser<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** Events of this tab's session only. */
  onEvent(cb: (method: string, params: Record<string, unknown>) => void): () => void;
  /** The tab closed or Chrome exited. */
  readonly closed: boolean;
}

/** A POST the page sent: URL, body and the headers that went on the wire (lower-case names). */
export interface SentRequest {
  url: string;
  body: string;
  headers: Record<string, string>;
}

export interface ObservedResponse {
  url: string;
  status: number;
  body: string;
}

export class TabClosedError extends Error {
  constructor() {
    super("Tab Flow đã đóng");
  }
}

export class WaitTimeout extends Error {}

export class Aborted extends Error {
  constructor() {
    super("Đã huỷ");
  }
}

/** How long `navigate` waits for Chrome's Page.navigate reply before letting the caller watch the page instead. */
export const NAV_REPLY_MS = 15_000;

const KEYS: Record<string, [key: string, vk: number, text?: string]> = {
  Enter: ["Enter", 13, "\r"],
  Escape: ["Escape", 27],
  Tab: ["Tab", 9],
  Backspace: ["Backspace", 8],
  Delete: ["Delete", 46],
  End: ["End", 35],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowRight: ["ArrowRight", 39],
  a: ["a", 65, "a"],
};

/** CDP modifier bits. */
export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 } as const;

const MAX_BODY = 8 * 1024 * 1024;

/**
 * A watched response being received. Its bytes are streamed to us (`Network.streamResourceContent`) because
 * Flow reads some answers as a stream and cancels the rest once it has the first frame — Chrome then reports the
 * load as aborted and `getResponseBody` has nothing (seen live for extend, 03/11/2026). Without streaming
 * (older Chrome), the body is read once the load finishes.
 */
interface PendingResponse {
  url: string;
  status: number;
  /** Streamed bytes, null until streaming is confirmed. */
  chunks: Buffer[] | null;
  /** Bytes that arrived before the stream command answered. */
  early: Buffer[];
  size: number;
  stream: Promise<boolean>;
}

interface ResponseWatch {
  filter: (url: string) => boolean;
  cb: (r: ObservedResponse) => void;
}

export class TabControl {
  private world: number | null = null;
  private netOn = false;
  private readonly pending = new Map<string, PendingResponse>();
  private readonly responseWatches = new Set<ResponseWatch>();
  private readonly requestWatches = new Set<{ filter: (url: string) => boolean; cb: (url: string) => void }>();
  /** POSTs being matched with their ExtraInfo (the headers Chrome really sent, cookies included); memory only. */
  private readonly detail = new Map<string, { url?: string; body?: string; headers?: Record<string, string>; extra?: Record<string, string> }>();
  private readonly detailWatches = new Set<{ filter: (url: string) => boolean; cb: (r: SentRequest) => void }>();
  private chooser: { files: string[]; resolve: () => void; reject: (e: Error) => void } | null = null;
  private readonly off: () => void;
  private disposed = false;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private behavior: BehaviorProfile = DEFAULT_BEHAVIOR;
  private lastMouse: { x: number; y: number } | null = null;

  constructor(
    private readonly ch: TabChannel,
    opts: { sleep?: (ms: number) => Promise<void>; random?: () => number } = {},
  ) {
    this.sleepFn = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = opts.random ?? Math.random;
    this.off = ch.onEvent((m, p) => this.onEvent(m, p));
  }

  /** Sets the per-profile behavioral fingerprint (typing speed, click rhythm, mouse style). */
  setBehavior(b: BehaviorProfile): void {
    this.behavior = b;
  }

  get targetId(): string {
    return this.ch.targetId;
  }

  get closed(): boolean {
    return this.disposed || this.ch.closed;
  }

  private alive() {
    if (this.closed) throw new TabClosedError();
  }

  /**
   * Fetches `url` with the browser's own network stack (the profile's cookies, proxy and exit IP), the way the
   * page itself would load it. Used when a direct signed-URL download is refused. Returns a byte stream.
   */
  async fetchStream(url: string, signal?: AbortSignal): Promise<{ status: number; declared: number; stream: import("node:stream").Readable }> {
    this.alive();
    const { Readable } = await import("node:stream");
    const r = await this.ch.send<{ resource: { success: boolean; httpStatusCode?: number; stream?: string; headers?: Record<string, string>; netErrorName?: string } }>(
      "Network.loadNetworkResource",
      { frameId: this.ch.targetId, url, options: { disableCache: false, includeCredentials: true } },
      30_000,
    );
    const res = r.resource;
    if (!res.success || !res.stream) return { status: res.httpStatusCode ?? 0, declared: 0, stream: Readable.from([]) };
    const handle = res.stream;
    const ch = this.ch;
    const len = Object.entries(res.headers ?? {}).find(([k]) => k.toLowerCase() === "content-length")?.[1];
    async function* chunks() {
      try {
        for (;;) {
          if (signal?.aborted) throw new Aborted();
          const c = await ch.send<{ data: string; base64Encoded?: boolean; eof: boolean }>("IO.read", { handle, size: 1 << 20 }, 30_000);
          if (c.data) yield Buffer.from(c.data, c.base64Encoded ? "base64" : "binary");
          if (c.eof) break;
        }
      } finally {
        await ch.send("IO.close", { handle }, 5000).catch(() => {});
      }
    }
    return { status: res.httpStatusCode ?? 200, declared: Number(len ?? 0), stream: Readable.from(chunks()) };
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new Aborted());
    if (!signal) return this.sleepFn(ms);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(new Aborted());
      signal.addEventListener("abort", onAbort, { once: true });
      void this.sleepFn(ms).then(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      });
    });
  }

  private jitter(a: number, b: number) {
    return this.sleepFn(Math.round(a + this.random() * (b - a)));
  }

  // ───────────── events ─────────────

  private onEvent(method: string, p: Record<string, unknown>) {
    switch (method) {
      case "Network.requestWillBeSent": {
        const req = p["request"] as { url?: string; method?: string; postData?: string; headers?: Record<string, string> } | undefined;
        const url = req?.url;
        if (url) for (const w of this.requestWatches) if (w.filter(url)) w.cb(url);
        const id = p["requestId"] as string | undefined;
        if (url && id && req?.method === "POST" && typeof req.postData === "string" && [...this.detailWatches].some((w) => w.filter(url))) {
          this.noteDetail(id, { url, body: req.postData, headers: req.headers ?? {} });
        }
        break;
      }
      case "Network.requestWillBeSentExtraInfo": {
        const id = p["requestId"] as string | undefined;
        const headers = p["headers"] as Record<string, string> | undefined;
        if (id && headers && this.detailWatches.size) this.noteDetail(id, { extra: headers });
        break;
      }
      case "Network.responseReceived": {
        const r = p["response"] as { url?: string; status?: number } | undefined;
        const id = p["requestId"] as string | undefined;
        if (!r?.url || !id) break;
        if (![...this.responseWatches].some((w) => w.filter(r.url!))) break;
        const entry: PendingResponse = { url: r.url, status: r.status ?? 0, chunks: null, early: [], size: 0, stream: Promise.resolve(false) };
        entry.stream = this.ch
          .send<{ bufferedData?: string }>("Network.streamResourceContent", { requestId: id }, 5000)
          .then((x) => {
            const head = Buffer.from(x.bufferedData ?? "", "base64");
            entry.chunks = [head, ...entry.early];
            entry.size += head.length;
            entry.early = [];
            return true;
          })
          .catch(() => false);
        this.pending.set(id, entry);
        break;
      }
      case "Network.dataReceived": {
        const entry = this.pending.get(p["requestId"] as string);
        const data = p["data"];
        if (!entry || typeof data !== "string" || !data) break;
        const b = Buffer.from(data, "base64");
        entry.size += b.length;
        (entry.chunks ?? entry.early).push(b);
        break;
      }
      case "Network.loadingFinished": {
        const id = p["requestId"] as string;
        const entry = this.pending.get(id);
        if (!entry) break;
        this.pending.delete(id);
        void entry.stream.then((streamed) => {
          if (streamed && entry.size) return this.deliver(entry, Buffer.concat(entry.chunks!).toString("utf8"));
          if (Number(p["encodedDataLength"] ?? 0) > MAX_BODY) {
            this.net.lastError = "body too large";
            return;
          }
          return this.ch
            .send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: id }, 10_000)
            .then(({ body, base64Encoded }) => this.deliver(entry, base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body))
            .catch((e: unknown) => {
              this.net.bodyErrors++;
              this.net.lastError = e instanceof Error ? e.message.slice(0, 200) : String(e);
            });
        });
        break;
      }
      case "Network.loadingFailed": {
        const id = p["requestId"] as string;
        const entry = this.pending.get(id);
        if (!entry) break;
        this.pending.delete(id);
        const why = String(p["errorText"] ?? "loading failed").slice(0, 200);
        void entry.stream.then((streamed) => {
          // The page cancelled the rest of a stream it had read: what arrived is still its answer.
          if (streamed && entry.size) return this.deliver(entry, Buffer.concat(entry.chunks!).toString("utf8"));
          this.net.failed++;
          this.net.lastError = why;
        });
        break;
      }
      case "Page.fileChooserOpened": {
        const c = this.chooser;
        if (!c) break;
        this.chooser = null;
        void this.ch
          .send("DOM.setFileInputFiles", { files: c.files, backendNodeId: p["backendNodeId"] })
          .then(() => c.resolve())
          .catch((e: unknown) => c.reject(e instanceof Error ? e : new Error(String(e))));
        break;
      }
    }
  }

  private deliver(entry: PendingResponse, body: string) {
    if (body.length > MAX_BODY) {
      this.net.lastError = "body too large";
      return;
    }
    this.net.bodies++;
    for (const w of this.responseWatches) if (w.filter(entry.url)) w.cb({ url: entry.url, status: entry.status, body });
  }

  /** Counters of watched responses (bodies read, body errors, failed loads): logged when an expected answer never came. */
  readonly net = { bodies: 0, bodyErrors: 0, failed: 0, lastError: null as string | null };

  async enableNetwork(): Promise<void> {
    this.alive();
    if (this.netOn) return;
    await this.ch.send("Network.enable", { maxTotalBufferSize: 64 * 1024 * 1024, maxResourceBufferSize: MAX_BODY });
    this.netOn = true;
  }

  async disableNetwork(): Promise<void> {
    if (!this.netOn) return;
    this.netOn = false;
    this.pending.clear();
    if (!this.ch.closed) await this.ch.send("Network.disable", {}, 4000).catch(() => {});
  }

  onResponse(filter: (url: string) => boolean, cb: (r: ObservedResponse) => void): () => void {
    const w = { filter, cb };
    this.responseWatches.add(w);
    return () => this.responseWatches.delete(w);
  }

  onRequest(filter: (url: string) => boolean, cb: (url: string) => void): () => void {
    const w = { filter, cb };
    this.requestWatches.add(w);
    return () => this.requestWatches.delete(w);
  }

  /**
   * POSTs the page sends to matching URLs, with their body and the headers Chrome put on the wire (request +
   * ExtraInfo, in whichever order they arrive). Delivered once both halves are known; kept only in memory.
   */
  onRequestSent(filter: (url: string) => boolean, cb: (r: SentRequest) => void): () => void {
    const w = { filter, cb };
    this.detailWatches.add(w);
    return () => {
      this.detailWatches.delete(w);
      if (!this.detailWatches.size) this.detail.clear();
    };
  }

  private noteDetail(id: string, part: { url?: string; body?: string; headers?: Record<string, string>; extra?: Record<string, string> }) {
    const d = { ...(this.detail.get(id) ?? {}), ...part };
    if (d.url !== undefined && d.body !== undefined && d.extra) {
      this.detail.delete(id);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries({ ...(d.headers ?? {}), ...d.extra })) headers[k.toLowerCase()] = v;
      const r: SentRequest = { url: d.url, body: d.body, headers };
      for (const w of this.detailWatches) if (w.filter(r.url)) w.cb(r);
      return;
    }
    this.detail.set(id, d);
    // ExtraInfo of requests nobody watches also lands here: keep only the latest few.
    if (this.detail.size > 64) this.detail.delete(this.detail.keys().next().value!);
  }

  // ───────────── DOM (isolated world) ─────────────

  async evaluate<T>(expression: string): Promise<T> {
    this.alive();
    const run = async (retry: boolean): Promise<T> => {
      if (this.world === null) {
        const r = await this.ch.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: this.ch.targetId, worldName: "fs-flow-driver", grantUniveralAccess: false }, 8000);
        this.world = r.executionContextId;
      }
      try {
        const r = await this.ch.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
          "Runtime.evaluate",
          { expression, contextId: this.world, returnByValue: true, awaitPromise: true, silent: true },
          15_000,
        );
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "script error");
        return (r.result?.value ?? null) as T;
      } catch (e) {
        // Navigations destroy the isolated world: make a new one once.
        this.world = null;
        if (retry && /context|Cannot find|destroyed/i.test(String(e))) return run(false);
        throw e;
      }
    };
    return run(true);
  }

  /** Polls `probe` until it returns a truthy value. */
  async waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs: number, opts: { everyMs?: number; signal?: AbortSignal; what?: string } = {}): Promise<T> {
    const every = opts.everyMs ?? 400;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (opts.signal?.aborted) throw new Aborted();
      this.alive();
      const v = await probe().catch(() => null);
      if (v) return v;
      if (Date.now() >= deadline) throw new WaitTimeout(opts.what ? `Hết thời gian chờ: ${opts.what}` : "Hết thời gian chờ");
      await this.sleep(every, opts.signal);
    }
  }

  // ───────────── input ─────────────

  /**
   * Moves the mouse along a quadratic bezier curve from its last known position to (x, y), with optional
   * overshoot and correction — the way a person's hand actually moves, not a teleport.
   */
  async moveMouse(x: number, y: number): Promise<void> {
    this.alive();
    const from = this.lastMouse ?? { x: x - 200, y: y - 100 };
    const dist = Math.hypot(x - from.x, y - from.y);
    if (dist < 3) {
      this.lastMouse = { x, y };
      return;
    }

    const b = this.behavior;
    const speed = Math.max(0.3, b.mouseSpeed);
    const smooth = Math.max(0.5, b.mouseSmoothness);
    const steps = Math.max(4, Math.min(30, Math.round((dist / 15) * smooth)));

    // Control point: perpendicular offset proportional to distance, randomised side.
    const side = this.random() > 0.5 ? 1 : -1;
    const perpX = -(y - from.y) / dist;
    const perpY = (x - from.x) / dist;
    const curve = dist * 0.15 * side * (0.5 + this.random());
    const cx = (from.x + x) / 2 + perpX * curve;
    const cy = (from.y + y) / 2 + perpY * curve;

    // Optional overshoot: aim slightly past the target, then correct.
    let tx = x;
    let ty = y;
    const overshoot = this.random() < b.overshootChance && dist > 30;
    if (overshoot) {
      const over = 3 + this.random() * 8;
      tx = x + Math.round(((x - from.x) / dist) * over);
      ty = y + Math.round(((y - from.y) / dist) * over);
    }

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      // Ease-in-out: slow start, fast middle, slow end.
      const ease = t < 0.5 ? 2 * t * t : -1 + (4 - 2 * t) * t;
      const bx = Math.round((1 - ease) * (1 - ease) * from.x + 2 * (1 - ease) * ease * cx + ease * ease * tx);
      const by = Math.round((1 - ease) * (1 - ease) * from.y + 2 * (1 - ease) * ease * cy + ease * ease * ty);
      await this.ch.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: bx, y: by });
      await this.jitter(Math.round(4 / speed), Math.round(12 / speed));
    }

    if (overshoot) {
      // Correct back to the real target.
      await this.jitter(30, 80);
      await this.ch.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await this.jitter(10, 30);
    }

    this.lastMouse = { x, y };
  }

  async click(x: number, y: number): Promise<void> {
    this.alive();
    await this.moveMouse(x, y);
    await this.jitter(30, 80);
    const send = (type: string, extra: Record<string, unknown> = {}) => this.ch.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
    await send("mousePressed", { button: "left", buttons: 1, clickCount: 1 });
    await this.jitter(50, 110);
    await send("mouseReleased", { button: "left", buttons: 0, clickCount: 1 });
  }

  async hover(x: number, y: number): Promise<void> {
    this.alive();
    await this.ch.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  async key(name: keyof typeof KEYS, modifiers = 0): Promise<void> {
    this.alive();
    const k = KEYS[name];
    if (!k) throw new Error(`unknown key ${name}`);
    const [key, vk, text] = k;
    const code = key.length === 1 ? `Key${key.toUpperCase()}` : key;
    const nativeModifiers = this.ch.platform === "darwin" && (modifiers & MOD.ctrl) ? (modifiers & ~MOD.ctrl) | MOD.meta : modifiers;
    const commands = this.ch.platform === "darwin" && name === "a" && (nativeModifiers & MOD.meta) ? ["selectAll"] : undefined;
    await this.ch.send("Input.dispatchKeyEvent", {
      type: text && !nativeModifiers ? "keyDown" : "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: vk,
      modifiers: nativeModifiers,
      ...(text && !nativeModifiers ? { text } : {}),
      ...(commands ? { commands } : {}),
    });
    await this.jitter(30, 70);
    await this.ch.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk, modifiers: nativeModifiers });
  }

  /** Types like an IME commit, in short chunks. */
  async insertText(text: string): Promise<void> {
    for (let i = 0; i < text.length; i += 120) {
      this.alive();
      await this.ch.send("Input.insertText", { text: text.slice(i, i + 120) });
      await this.jitter(30, 80);
    }
  }

  /**
   * Types text the way a person types: word by word, each character with its own delay, occasional
   * "thinking" pauses between words. The speed comes from the profile's behavioral fingerprint, so
   * each account types at its own pace. Falls back to `insertText` for strings over 2000 chars
   * (paste-like content where per-char typing would take too long).
   */
  async typeText(text: string, signal?: AbortSignal): Promise<void> {
    if (text.length > 2000) return this.insertText(text);
    const b = this.behavior;
    const words = text.split(/(\s+)/); // keep whitespace tokens
    for (const word of words) {
      if (!word) continue;
      this.alive();
      if (signal?.aborted) throw new Aborted();
      if (/^\s+$/.test(word)) {
        // Whitespace: send as-is, brief pause.
        await this.ch.send("Input.insertText", { text: word });
        await this.jitter(20, 60);
        continue;
      }
      for (const char of word) {
        this.alive();
        if (signal?.aborted) throw new Aborted();
        await this.ch.send("Input.insertText", { text: char });
        const cps = b.typingCps[0] + this.random() * (b.typingCps[1] - b.typingCps[0]);
        await this.sleepFn(Math.round(1000 / cps));
      }
      // Thinking pause between words.
      if (this.random() < b.thinkingPauseChance) {
        await this.sleepFn(Math.round(b.thinkingPauseMs[0] + this.random() * (b.thinkingPauseMs[1] - b.thinkingPauseMs[0])));
      }
    }
  }

  /**
   * Chrome's own downloads for this browser: "deny" while the app fetches a result itself (Flow's Download menu
   * also triggers a browser download), "default" to give the person their normal downloads back.
   */
  async setDownloads(behavior: "deny" | "default"): Promise<void> {
    this.alive();
    await this.ch.sendBrowser("Browser.setDownloadBehavior", { behavior }, 4000);
  }

  /**
   * Saves the next download this Chrome makes into `dir` and returns the finished file. Used for a Flow scene:
   * the page assembles it itself and hands it to Chrome as a download (a `blob:` URL), the way a person saves it.
   * Chrome names the file by its own id; the file is done once no partial file is left and its size holds.
   * Chrome's normal downloads come back afterwards.
   */
  async captureDownload(dir: string, start: () => Promise<void>, timeoutMs: number, signal?: AbortSignal): Promise<string> {
    this.alive();
    fs.mkdirSync(dir, { recursive: true });
    const before = new Set(fs.readdirSync(dir));
    const partial = (n: string) => /\.(crdownload|tmp|part)$/i.test(n);
    await this.ch.sendBrowser("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: dir, eventsEnabled: false }, 4000);
    try {
      await start();
      const deadline = Date.now() + timeoutMs;
      let last: { name: string; size: number; same: number } | null = null;
      for (;;) {
        if (signal?.aborted) throw new Aborted();
        this.alive();
        const fresh = fs.readdirSync(dir).filter((n) => !before.has(n));
        const done = fresh.filter((n) => !partial(n));
        if (done.length && !fresh.some(partial)) {
          const name = done[0]!;
          const size = fs.statSync(path.join(dir, name)).size;
          if (last && last.name === name && last.size === size && size > 0) {
            if (++last.same >= 2) return path.join(dir, name);
          } else last = { name, size, same: 0 };
        }
        if (Date.now() > deadline) throw new WaitTimeout("Chrome chưa lưu xong tệp Flow xuất ra");
        await this.sleep(500, signal);
      }
    } finally {
      if (!this.ch.closed) await this.ch.sendBrowser("Browser.setDownloadBehavior", { behavior: "default" }, 4000).catch(() => {});
    }
  }

  /**
   * Starts loading `url`. Chrome answers Page.navigate only once the page commits, which can take long through a
   * slow proxy: after `replyMs` this returns and the caller waits for the page itself (its own timeout), instead of
   * failing the job on a late reply. A navigation Chrome rejects (proxy down, DNS…) still throws.
   */
  async navigate(url: string, replyMs = NAV_REPLY_MS): Promise<void> {
    this.alive();
    this.world = null;
    const sent = this.ch.send<{ errorText?: string }>("Page.navigate", { url }, replyMs + 60_000);
    sent.catch(() => {}); // a reply that arrives (or fails) after we stopped waiting is not an error
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), replyMs);
    });
    const r = await Promise.race([sent, late]).finally(() => clearTimeout(timer));
    if (r && r.errorText) throw new Error(`Không mở được Flow (${r.errorText})`);
  }

  /** Brings this tab to the front of its window (background tabs pause animations Flow's menus wait for). */
  async activate(): Promise<void> {
    this.alive();
    await this.ch.sendBrowser("Target.activateTarget", { targetId: this.ch.targetId });
  }

  /** Restores the window when it is minimised, so Flow keeps rendering while it is driven. */
  async ensureWindowShown(): Promise<void> {
    this.alive();
    const { windowId, bounds } = await this.ch.sendBrowser<{ windowId: number; bounds: { windowState?: string } }>("Browser.getWindowForTarget", { targetId: this.ch.targetId });
    if (bounds.windowState === "minimized") await this.ch.sendBrowser("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
  }

  /**
   * Hands `files` to the next native file chooser this tab opens (Flow creates its file input on click, so it is
   * never in the DOM). Resolves once Chrome accepted the files.
   */
  async withFileChooser(files: string[], open: () => Promise<void>, timeoutMs = 15_000): Promise<void> {
    this.alive();
    await this.ch.send("Page.enable");
    await this.ch.send("Page.setInterceptFileChooserDialog", { enabled: true });
    try {
      const filled = new Promise<void>((resolve, reject) => {
        this.chooser = { files, resolve, reject };
      });
      await open();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        filled,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new WaitTimeout("Flow không mở hộp chọn tệp")), timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
    } finally {
      this.chooser = null;
      if (!this.ch.closed) {
        await this.ch.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
        await this.ch.send("Page.disable").catch(() => {});
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    void this.disableNetwork();
    this.disposed = true;
    this.off();
    this.responseWatches.clear();
    this.requestWatches.clear();
    this.detailWatches.clear();
    this.detail.clear();
    this.chooser?.reject(new TabClosedError());
    this.chooser = null;
  }
}
