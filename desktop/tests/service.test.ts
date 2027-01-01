import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioService } from "../src/main/service";
import { Store } from "../src/main/store";
import type { Vault } from "../src/main/vault";
import type { ChromeExit, ChromeSession, Emulation, FileChooserRequest } from "../src/main/chrome/session";
import type { OwnedPrefs } from "../src/main/chrome/prefs";
import type { Forwarder } from "../src/main/proxy/forwarder";
import { PlainChromeError, type PlainChrome } from "../src/main/chrome/plain";
import { GOOGLE_SIGNIN_URL, StudioError, type ProxyCheck, type TabInfo } from "../../src/studio/api";
import { VOICES } from "../../src/studio/domain/character";

const SECRET = "Unique-Proxy-Secret-42";

class FakeSession extends EventEmitter {
  static created: FakeSession[] = [];
  pid = 4242;
  exited: ChromeExit | null = null;
  tabs: TabInfo[] = [{ id: "T1", title: "Flow", url: "https://flow.google.com/", active: true }];
  cookies: { name: string; domain: string }[] = [];
  emulations: Emulation[] = [];
  constructor(
    readonly chromePath: string,
    readonly args: string[],
    readonly opts: { emulation: Emulation | null; initialUrl?: string | undefined; env?: Record<string, string> | undefined },
  ) {
    super();
    FakeSession.created.push(this);
  }
  async setEmulation(e: Emulation) {
    this.emulations.push(e);
    return 3;
  }
  get hasExited() {
    return this.exited !== null;
  }
  get diagnostics() {
    return "";
  }
  async start() {}
  listTabs() {
    return this.tabs;
  }
  async refreshActive() {}
  async capture() {
    return { tabId: "T1", data: "AAAA", width: 800, height: 450 };
  }
  async cookieNames() {
    return this.cookies;
  }
  inputs: unknown[] = [];
  async input(ev: unknown) {
    this.inputs.push(ev);
  }
  filled: { req: FileChooserRequest; files: string[] }[] = [];
  async setFiles(req: FileChooserRequest, files: string[]) {
    this.filled.push({ req, files });
  }
  async activateTab() {}
  async closeTab() {}
  opened: { url: string; newTab: boolean }[] = [];
  async openUrl(url: string, newTab: boolean) {
    this.opened.push({ url, newTab });
  }
  async focus() {}
  bounds: { x: number; y: number; width: number; height: number } | null = null;
  /** Where Chrome put the window at launch (tests set it to simulate a saved off-screen placement). */
  static launchBounds = { x: 100, y: 80, width: 1280, height: 860 };
  moves = 0;
  async setBounds(r: { x: number; y: number; width: number; height: number }) {
    this.bounds = r;
    this.moves++;
  }
  async windowBounds() {
    return { ...(this.bounds ?? FakeSession.launchBounds), state: "normal" };
  }
  /** What the IP-echo page + probe script return in the background tab, per URL (tests override it). */
  static defaultProbe = (): unknown =>
    JSON.stringify({ text: '{"success":true,"ip":"203.0.113.9","country_code":"JP"}', timezone: "Asia/Tokyo", expected: "Asia/Tokyo", languages: ["ja-JP", "ja"], candidates: [] });
  static probe: (url: string) => unknown = () =>
    JSON.stringify({ text: '{"success":true,"ip":"203.0.113.9","country_code":"JP"}', timezone: "Asia/Tokyo", expected: "Asia/Tokyo", languages: ["ja-JP", "ja"], candidates: [] });
  probes: string[] = [];
  async probeInBackgroundTab(url: string) {
    this.probes.push(url);
    return FakeSession.probe(url);
  }
  exit(e: Omit<ChromeExit, "requested"> & { requested?: boolean }) {
    this.exited = { requested: false, ...e };
    this.emit("exit", this.exited);
  }
  async stop() {
    this.exit({ code: 0, signal: null, requested: true });
    return this.exited!;
  }
}

class FakePlain extends EventEmitter {
  static created: FakePlain[] = [];
  pid = 5151;
  exited: ChromeExit | null = null;
  startError: Error | null = null;
  focused = 0;
  stops = 0;
  constructor(
    readonly chromePath: string,
    readonly args: string[],
    readonly opts: { env?: Record<string, string> | undefined },
  ) {
    super();
    FakePlain.created.push(this);
  }
  get hasExited() {
    return this.exited !== null;
  }
  get diagnostics() {
    return "";
  }
  async start() {
    if (this.startError) {
      this.exit({ code: 0, signal: null });
      throw this.startError;
    }
  }
  async focus() {
    this.focused++;
    return true;
  }
  exit(e: Omit<ChromeExit, "requested"> & { requested?: boolean }) {
    this.exited = { requested: false, ...e };
    this.emit("exit", this.exited);
  }
  async stop() {
    this.stops++;
    if (!this.exited) this.exit({ code: 0, signal: null, requested: true });
    return this.exited!;
  }
}

const vault: Vault = {
  available: () => true,
  encrypt: (s) => Buffer.from(`E:${Buffer.from(s).toString("hex")}`),
  decrypt: (b) => Buffer.from(Buffer.from(b).toString().slice(2), "hex").toString(),
};

const dirs: string[] = [];
const services: StudioService[] = [];
afterEach(async () => {
  for (const s of services.splice(0)) await s.shutdown();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  FakeSession.created = [];
  FakeSession.launchBounds = { x: 100, y: 80, width: 1280, height: 860 };
  FakeSession.probe = FakeSession.defaultProbe;
  FakePlain.created = [];
});

const TOKYO: ProxyCheck = { ok: true, checkedAt: 1, ip: "203.0.113.9", country: "Nhật Bản", countryCode: "JP", timezone: "Asia/Tokyo", latencyMs: 50 };

function setup(opts: { setProfileHidden?: (pid: number, hide: boolean) => Promise<boolean>; now?: () => number; check?: ProxyCheck; windowPlacement?: boolean; placement?: { x: number; y: number; width: number; height: number }; cookies?: () => { name: string; domain: string }[] | null; plainStartError?: Error; pickFiles?: (o: { multiple: boolean; title: string }) => Promise<string[]>; fetchVoice?: (voiceId: string, dir: string, opts: { proxyPort: number | null }) => Promise<{ file: string; bytes: number }> } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-svc-"));
  dirs.push(dataDir);
  const store = new Store(path.join(dataDir, "flow-studio.db"), vault);
  const forwarders: { closed: boolean; upstream: unknown; failed: number }[] = [];
  const check = vi.fn(async (): Promise<ProxyCheck> => opts.check ?? TOKYO);
  const prefs: { dir: string; owned: OwnedPrefs }[] = [];
  const svc = new StudioService({
    dataDir,
    store,
    vault,
    version: "test",
    platform: opts.setProfileHidden ? "darwin-x64" : "test",
    setProfileHidden: opts.setProfileHidden,
    locateChrome: () => ({ found: true, path: "/usr/bin/chrome", version: "140.0.0.0" }),
    createSession: (p, a, o) => new FakeSession(p, a, o) as unknown as ChromeSession,
    createPlain: (p, a, o) => {
      const f = new FakePlain(p, a, o);
      if (opts.plainStartError) f.startError = opts.plainStartError;
      return f as unknown as PlainChrome;
    },
    readCookies: async () => (opts.cookies ? opts.cookies() : null),
    machineTimeZone: () => "Asia/Saigon",
    preparePrefs: async (dir, owned) => {
      prefs.push({ dir, owned });
      return { hasWindowPlacement: !!opts.windowPlacement || !!opts.placement, windowPlacement: opts.placement ?? null };
    },
    startForwarder: async (upstream): Promise<Forwarder> => {
      const f = { closed: false, upstream, failed: 0 };
      forwarders.push(f);
      return { port: 50000 + forwarders.length, address: `127.0.0.1:${50000 + forwarders.length}`, stats: () => ({ ok: 0, failed: f.failed, lastError: null }), close: async () => void (f.closed = true) };
    },
    checkVia: check,
    tickMs: 20,
    ...(opts.now ? { now: opts.now } : {}),
    healthEveryMs: 0,
    getWorkArea: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
    ...(opts.pickFiles ? { pickFiles: opts.pickFiles } : {}),
    ...(opts.fetchVoice ? { fetchVoiceSample: opts.fetchVoice } : {}),
  });
  services.push(svc);
  return { svc, store, dataDir, forwarders, check, prefs };
}

const withProxy = { name: "Mây Sớm", avatar: 1, note: "", proxy: { mode: "set" as const, raw: `http://u:${SECRET}@proxy.example:8000` } };
const settle = () => new Promise((r) => setTimeout(r, 60));

describe("StudioService", () => {
  it("never exposes the proxy password in snapshots", async () => {
    const { svc } = setup();
    await svc.createProfile(withProxy);
    expect(JSON.stringify(svc.snapshot())).not.toContain(SECRET);
    expect(svc.snapshot().profiles[0]?.proxy).toMatchObject({ host: "proxy.example", username: "u", hasPassword: true });
  });

  it("rejects duplicate names (case-insensitive) and invalid proxies with field errors", async () => {
    const { svc } = setup();
    await svc.createProfile(withProxy);
    await expect(svc.createProfile({ ...withProxy, name: "mây sớm" })).rejects.toMatchObject({ code: "invalid", fields: { name: expect.any(String) } });
    await expect(svc.createProfile({ ...withProxy, name: "B", proxy: { mode: "set", raw: "ftp://x:1" } })).rejects.toMatchObject({ fields: { proxy: expect.any(String) } });
  });

  it("fails closed: a failing proxy pre-flight never launches Chrome (AC-PRF-04)", async () => {
    const { svc, forwarders } = setup({ check: { ok: false, checkedAt: 1, error: "Proxy từ chối kết nối" } });
    const p = await svc.createProfile(withProxy);
    await expect(svc.startChrome(p.id)).rejects.toMatchObject({ code: "proxy" });
    expect(FakeSession.created).toHaveLength(0);
    expect(forwarders[0]?.closed).toBe(true);
    const snap = svc.snapshot().profiles[0]!;
    expect(snap.chrome.state).toBe("error");
    expect(snap.proxy?.lastCheck?.ok).toBe(false);
  });

  it("launches Chrome through the forwarder with the profile's own data dir", async () => {
    const { svc, dataDir, forwarders } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    const s = FakeSession.created[0]!;
    expect(s.args).toContain(`--user-data-dir=${path.join(dataDir, "profiles", p.id)}`);
    expect(s.args).toContain("--proxy-server=http://127.0.0.1:50001");
    expect(s.args.join(" ")).not.toContain(SECRET);
    expect(forwarders[0]?.upstream).toMatchObject({ password: SECRET });
    expect(svc.snapshot().profiles[0]?.chrome).toMatchObject({ state: "running", tabs: [{ id: "T1" }] });
    // New profile without a known session opens the Google sign-in page first — after the overrides are in place.
    expect(s.args.at(-1)).toBe("about:blank");
    expect(s.opts.initialUrl).toContain("accounts.google.com");
  });

  it("matches time zone and languages to the proxy exit before any page runs", async () => {
    const { svc, prefs, dataDir } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    const s = FakeSession.created[0]!;
    expect(s.opts.emulation).toEqual({ timezoneId: "Asia/Tokyo" });
    expect(s.args).toContain("--lang=ja");
    expect(s.opts.env).toEqual({ LANGUAGE: "ja" });
    expect(prefs[0]).toEqual({ dir: path.join(dataDir, "profiles", p.id), owned: { languages: ["ja-JP", "ja"], uiLocale: "ja", proxied: true } });
    expect(svc.snapshot().profiles[0]?.network.applied).toMatchObject({ timezone: "Asia/Tokyo", languages: ["ja-JP", "ja"], countryCode: "JP" });
  });

  it("fails closed when the proxy's time zone cannot be determined", async () => {
    const { svc, forwarders } = setup({ check: { ok: true, checkedAt: 1, ip: "203.0.113.5", countryCode: "US", country: "Hoa Kỳ" } });
    const p = await svc.createProfile(withProxy);
    await expect(svc.startChrome(p.id)).rejects.toMatchObject({ code: "network", fields: { timezone: expect.any(String) } });
    expect(FakeSession.created).toHaveLength(0);
    expect(forwarders[0]?.closed).toBe(true);
    expect(svc.snapshot().profiles[0]?.chrome).toMatchObject({ state: "error", error: expect.stringContaining("giờ") });
  });

  it("a fixed zone opens even without a zone from the IP service; invalid fixed values are refused on save", async () => {
    const { svc } = setup({ check: { ok: true, checkedAt: 1, countryCode: "US" } });
    await expect(svc.createProfile({ ...withProxy, network: { timezone: { mode: "fixed", value: "Mars/Base" }, language: { mode: "proxy", value: null } } })).rejects.toMatchObject({
      code: "invalid",
      fields: { timezone: expect.any(String) },
    });
    const p = await svc.createProfile({ ...withProxy, network: { timezone: { mode: "fixed", value: "America/New_York" }, language: { mode: "fixed", value: "en-US" } } });
    await svc.startChrome(p.id);
    expect(FakeSession.created[0]!.opts.emulation).toEqual({ timezoneId: "America/New_York" });
    expect(FakeSession.created[0]!.args).toContain("--lang=en-US");
  });

  it("keeps a remembered window size when not parking; only the first launch gets the default", async () => {
    const first = setup();
    await first.svc.updateSettings({ parkChrome: false });
    const a = await first.svc.createProfile(withProxy);
    await first.svc.startChrome(a.id);
    expect(FakeSession.created[0]!.args).toContain("--window-size=1280,860");
    FakeSession.created = [];
    const again = setup({ windowPlacement: true });
    await again.svc.updateSettings({ parkChrome: false });
    const b = await again.svc.createProfile(withProxy);
    await again.svc.startChrome(b.id);
    expect(FakeSession.created[0]!.args.some((x) => x.startsWith("--window-size") || x.startsWith("--window-position"))).toBe(false);
    expect(FakeSession.created[0]!.moves).toBe(0);
  });

  describe("Kiểm danh tính (what websites see from the profile's Chrome)", () => {
    it("re-checks the proxy, probes in a background tab on the IP page and reports every row as matching", async () => {
      const { svc, check } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      const before = check.mock.calls.length;
      const r = await svc.checkIdentity(p.id);
      expect(check.mock.calls.length).toBe(before + 1);
      expect(FakeSession.created[0]!.probes).toEqual([expect.stringMatching(/^https:\/\/ipwho\.is\//)]);
      expect(r.overall).toBe("ok");
      expect(r.rows.map((x) => `${x.key}:${x.status}`)).toEqual(["ip:ok", "country:ok", "timezone:ok", "language:ok", "webrtc:ok"]);
      expect(JSON.stringify(r)).not.toContain("203.0.113.9");
    });

    it("falls back to the second IP page when the first does not answer", async () => {
      FakeSession.probe = (url) =>
        JSON.stringify({ text: url.includes("ipwho") ? "<html>rate limited</html>" : '{"ip":"203.0.113.9","country":"JP"}', timezone: "Asia/Tokyo", expected: "Asia/Tokyo", languages: ["ja-JP"], candidates: [] });
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      const r = await svc.checkIdentity(p.id);
      expect(FakeSession.created[0]!.probes).toHaveLength(2);
      expect(r.rows.find((x) => x.key === "ip")!.status).toBe("ok");
    });

    it("flags a page that sees another country's IP, the wrong clock and a WebRTC leak", async () => {
      FakeSession.probe = () =>
        JSON.stringify({ text: '{"success":true,"ip":"198.51.100.4","country_code":"VN"}', timezone: "Asia/Saigon", expected: "Asia/Tokyo", languages: ["ja-JP"], candidates: ["candidate:2 1 udp 1686052607 198.51.100.4 5000 typ srflx raddr 0.0.0.0 rport 0"] });
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      const r = await svc.checkIdentity(p.id);
      expect(r.overall).toBe("fail");
      expect(r.rows.filter((x) => x.status === "fail").map((x) => x.key)).toEqual(["ip", "country", "timezone", "webrtc"]);
    });

    it("needs a controlled Chrome: stopped and plain sign-in Chrome are refused", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await expect(svc.checkIdentity(p.id)).rejects.toMatchObject({ code: "stopped" });
      await svc.startChrome(p.id, { mode: "plain" });
      await expect(svc.checkIdentity(p.id)).rejects.toMatchObject({ code: "plain" });
    });

    it("says so when no IP page answered at all", async () => {
      FakeSession.probe = () => null;
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      await expect(svc.checkIdentity(p.id)).rejects.toMatchObject({ code: "unavailable" });
    });
  });

  describe("Chrome parked in the app (user request 03/11: watch in the app, take it out only to operate)", () => {
    it("uses the owning browser PID on macOS, including restore and tiling", async () => {
      const setProfileHidden = vi.fn(async (_pid: number, _hide: boolean) => true);
      const { svc } = setup({ setProfileHidden });
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      const session = FakeSession.created[0]!;
      expect(session.args.some((arg) => arg.startsWith("--window-position"))).toBe(false);
      expect(svc.snapshot().profiles[0]?.chrome.parked).toBe(true);
      await svc.focusChrome(p.id);
      await svc.parkChrome(p.id);
      expect(await svc.tileWindows()).toBe(1);
      expect(setProfileHidden.mock.calls).toEqual([[session.pid, true], [session.pid, false], [session.pid, true], [session.pid, false]]);
      expect(svc.snapshot().profiles[0]?.chrome.parked).toBe(false);
    });

    it("applies the Mac profile locale before navigation even with the system time zone", async () => {
      const { svc } = setup({ setProfileHidden: async () => true });
      const p = await svc.createProfile({
        ...withProxy, proxy: { mode: "none" },
        network: { timezone: { mode: "system", value: null }, language: { mode: "fixed", value: "ja-JP" } },
      });
      await svc.startChrome(p.id);
      const session = FakeSession.created[0]!;
      expect(session.args.at(-1)).toBe("about:blank");
      expect(session.opts.emulation).toEqual({ timezoneId: "", locale: "ja" });
    });

    it("never reports a Mac window parked when the native hide failed", async () => {
      const { svc } = setup({ setProfileHidden: async () => false });
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      expect(svc.snapshot().profiles[0]?.chrome.parked).toBe(false);
      await expect(svc.parkChrome(p.id)).rejects.toMatchObject({ code: "unsupported" });
      expect(svc.snapshot().profiles[0]?.chrome.parked).toBe(false);
    });

    it("opens a controlled Chrome off every screen and brings it back centred on Lấy Chrome ra", async () => {
      const { svc } = setup();
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      const s = FakeSession.created[0]!;
      expect(s.args).toContain("--window-position=-1880,40");
      expect(s.args).toContain("--window-size=1280,860");
      // Chrome kept the window on screen (e.g. clamped): the session moves it off afterwards.
      expect(s.bounds).toEqual({ x: -1880, y: 40, width: 1280, height: 860 });
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(true);
      await svc.focusChrome(p.id);
      expect(s.bounds).toEqual({ x: 320, y: 90, width: 1280, height: 860 });
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(false);
      await svc.parkChrome(p.id);
      expect(s.bounds!.x + s.bounds!.width).toBeLessThan(0);
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(true);
    });

    it("does not move a window Chrome already opened off-screen", async () => {
      FakeSession.launchBounds = { x: -1880, y: 40, width: 1280, height: 860 };
      const { svc } = setup();
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      expect(FakeSession.created[0]!.moves).toBe(0);
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(true);
    });

    it("tiling brings parked windows onto the screen", async () => {
      const { svc } = setup();
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      await svc.tileWindows();
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(false);
    });

    it("never parks the plain sign-in Chrome and reopens a window saved off-screen where it can be seen", async () => {
      const { svc } = setup({ placement: { x: -1880, y: 40, width: 1280, height: 860 } });
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      expect(FakePlain.created[0]!.args).toContain("--window-position=320,90");
      expect(FakePlain.created[0]!.args).toContain("--window-size=1280,860");
      await expect(svc.parkChrome(p.id)).rejects.toMatchObject({ code: "plain" });
    });

    it("with parking off, rescues a controlled window that would reopen off-screen", async () => {
      FakeSession.launchBounds = { x: -1880, y: 40, width: 1280, height: 860 };
      const { svc } = setup({ placement: { x: -1880, y: 40, width: 1280, height: 860 } });
      await svc.updateSettings({ parkChrome: false });
      const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await svc.startChrome(p.id);
      expect(FakeSession.created[0]!.args).toContain("--window-position=320,90");
      expect(FakeSession.created[0]!.bounds).toEqual({ x: 320, y: 90, width: 1280, height: 860 });
      expect(svc.snapshot().profiles[0]!.chrome.parked).toBe(false);
    });
  });

  it("moves a running Chrome's clock when a rotating proxy comes back in another zone", async () => {
    const { svc, forwarders, check } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    check.mockResolvedValue({ ok: true, checkedAt: 2, countryCode: "US", timezone: "America/Los_Angeles" });
    forwarders[0]!.failed = 1;
    await settle();
    await settle();
    expect(FakeSession.created[0]!.emulations).toEqual([{ timezoneId: "America/Los_Angeles" }]);
    expect(svc.snapshot().profiles[0]?.network.applied?.timezone).toBe("America/Los_Angeles");
  });

  it("treats the user closing the window as a normal stop and a crash as an error (AC-PRF-07)", async () => {
    const { svc, forwarders } = setup();
    const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
    await svc.startChrome(p.id);
    FakeSession.created[0]!.exit({ code: 0, signal: null });
    expect(svc.snapshot().profiles[0]?.chrome.state).toBe("stopped");

    await svc.startChrome(p.id);
    FakeSession.created[1]!.exit({ code: 3, signal: null });
    const c = svc.snapshot().profiles[0]!.chrome;
    expect(c.state).toBe("error");
    expect(c.error).toContain("bất ngờ");
    expect(forwarders).toHaveLength(0);
  });

  it("enforces the concurrent Chrome limit", async () => {
    const { svc } = setup();
    await svc.updateSettings({ maxRunning: 1 });
    const a = await svc.createProfile({ ...withProxy, name: "A", proxy: { mode: "none" } });
    const b = await svc.createProfile({ ...withProxy, name: "B", proxy: { mode: "none" } });
    await svc.startChrome(a.id);
    await expect(svc.startChrome(b.id)).rejects.toMatchObject({ code: "limit" });
  });

  it("blocks deleting or re-proxying a running profile; deleting removes only its folder (AC-PRF-06)", async () => {
    const { svc, dataDir } = setup();
    const a = await svc.createProfile({ ...withProxy, name: "A" });
    const b = await svc.createProfile({ ...withProxy, name: "B", proxy: { mode: "none" } });
    await svc.startChrome(a.id);
    await expect(svc.deleteProfile(a.id)).rejects.toMatchObject({ code: "running" });
    await expect(svc.updateProfile(a.id, { ...withProxy, name: "A", proxy: { mode: "none" } })).rejects.toMatchObject({ code: "running" });
    await svc.stopChrome(a.id);
    fs.mkdirSync(path.join(dataDir, "profiles", b.id), { recursive: true });
    await svc.deleteProfile(a.id);
    expect(fs.existsSync(path.join(dataDir, "profiles", a.id))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, "profiles", b.id))).toBe(true);
    expect(svc.snapshot().profiles.map((p) => p.name)).toEqual(["B"]);
  });

  it("a profile that is not signed in opens Google sign-in that returns to Flow's current home (user report 03/11)", async () => {
    const { svc } = setup();
    const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
    await svc.startChrome(p.id);
    const u = new URL(FakeSession.created[0]!.args.at(-1)!);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/ServiceLogin");
    expect(u.searchParams.get("continue")).toBe("https://flow.google.com/");
  });

  it("reads the Google session from cookie names only, conservatively (AC-PRF-08)", async () => {
    const { svc } = setup();
    const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
    await svc.startChrome(p.id);
    const s = FakeSession.created[0]!;
    s.cookies = [{ name: "NID", domain: ".google.com" }];
    expect(await svc.refreshSession(p.id)).toBe("signed_out");
    s.cookies = [{ name: "__Secure-1PSID", domain: ".google.com" }];
    expect(await svc.refreshSession(p.id)).toBe("signed_in");
    await svc.stopChrome(p.id);
    // Next start of a signed-in profile goes straight to Flow.
    await svc.startChrome(p.id);
    expect(FakeSession.created[1]!.args.at(-1)).toBe("https://flow.google.com/");
  });

  it("re-checks a running profile's proxy when the forwarder starts failing, and clears when it recovers", async () => {
    const { svc, forwarders, check } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    expect(svc.snapshot().profiles[0]?.proxy?.lastCheck?.ok).toBe(true);
    check.mockResolvedValue({ ok: false, checkedAt: 2, error: "Proxy ngắt kết nối giữa chừng" });
    forwarders[0]!.failed = 3;
    await settle();
    expect(svc.snapshot().profiles[0]?.proxy?.lastCheck).toMatchObject({ ok: false, error: "Proxy ngắt kết nối giữa chừng" });
    check.mockResolvedValue({ ...TOKYO, checkedAt: 3 });
    await settle();
    expect(svc.snapshot().profiles[0]?.proxy?.lastCheck?.ok).toBe(true);
    // Chrome keeps running: the proxy problem is surfaced, traffic simply fails closed meanwhile.
    expect(svc.snapshot().profiles[0]?.chrome.state).toBe("running");
  });

  it("tiles every running Chrome window into a non-overlapping grid", async () => {
    const { svc } = setup();
    const a = await svc.createProfile({ ...withProxy, name: "A", proxy: { mode: "none" } });
    const b = await svc.createProfile({ ...withProxy, name: "B", proxy: { mode: "none" } });
    await expect(svc.tileWindows()).rejects.toMatchObject({ code: "stopped" });
    await svc.startChrome(a.id);
    await svc.startChrome(b.id);
    expect(await svc.tileWindows()).toBe(2);
    const [ra, rb] = FakeSession.created.map((s) => s.bounds!);
    expect(ra!.x + ra!.width).toBeLessThanOrEqual(rb!.x);
    expect(ra!.width).toBeGreaterThan(800);
  });

  it("produces live frames and refuses non-http URLs and closing the last tab", async () => {
    const { svc } = setup();
    const p = await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
    const frames: unknown[] = [];
    svc.on("frame", (f) => frames.push(f));
    await svc.startChrome(p.id);
    svc.setLiveFocus(p.id);
    await settle();
    await settle();
    expect(svc.getFrame(p.id)?.src).toBe("data:image/jpeg;base64,AAAA");
    expect(frames.length).toBeGreaterThan(0);
    await expect(svc.openUrl(p.id, "javascript:alert(1)")).rejects.toBeInstanceOf(StudioError);
    await expect(svc.closeTab(p.id, "T1")).rejects.toMatchObject({ code: "last_tab" });
  });

  describe("1080p copies of finished Veo videos", () => {
    const PID = "26d6e4ac-8ae3-44d8-a60c-b45b840c09c1";
    const ITEM = "a767eae2-bab7-43e6-ba89-01c8774ce1b3";
    const MEDIA = "2c1d5599-997d-4dfd-bc5b-16eb77bb5e2c";
    const madeVideo = async (model: "veo-3.1-lite" | "omni-1.1-flash") => {
      const t = setup();
      await t.svc.setQueuePaused(true);
      const p = await t.svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      const jobId = "11111111-2222-4333-8444-555555555555";
      t.store.insertJobs([{ id: jobId, batchId: "b1", profileId: p.id, pool: [p.id], pinned: false, spec: { mode: "video_text", prompt: "Egg coffee", model, aspect: "16:9", count: 1 }, estimate: 10 }], 1);
      t.store.updateJob(jobId, { status: "done", flow: { projectId: PID, outputs: [{ mediaId: MEDIA, itemId: ITEM }] }, updatedAt: 2 });
      t.store.insertOutput({ id: "22222222-2222-4333-8444-555555555555", jobId, index: 0, kind: "video", file: path.join(t.dataDir, "v.mp4"), bytes: 10, sha256: "x", mime: "video/mp4", mediaId: MEDIA, createdAt: 3 });
      return { ...t, profileId: p.id, jobId };
    };

    it("queues a 0-credit job pinned to the profile that made the video", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const v = await t.svc.upscaleOutput(t.jobId, 0);
      expect(v).toMatchObject({ profileId: t.profileId, pool: [t.profileId], pinned: true, estimate: 0, status: "queued" });
      expect(v.spec).toMatchObject({ mode: "video_upscale", source: { jobId: t.jobId, index: 0, mediaId: MEDIA, itemId: ITEM, projectId: PID } });
    });

    it("asking twice for the same video returns the same request", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const a = await t.svc.upscaleOutput(t.jobId, 0);
      const b = await t.svc.upscaleOutput(t.jobId, 0);
      expect(b.id).toBe(a.id);
      expect(t.svc.snapshot().jobs.filter((j) => j.spec.mode === "video_upscale")).toHaveLength(1);
    });

    it("Omni 360p videos get a 720p copy (AC-UPS-01); outputs not in the library are refused", async () => {
      const t = await madeVideo("omni-1.1-flash");
      const v = await t.svc.upscaleOutput(t.jobId, 0);
      expect(v).toMatchObject({ pinned: true, estimate: 0, spec: { mode: "video_upscale", upscaleTo: "720p", model: "omni-1.1-flash" } });
      await expect(t.svc.upscaleOutput(t.jobId, 1)).rejects.toThrow("Không thấy video này trong thư viện");
    });

    it("AC-EXT-02/03: extending a Veo video is a 12-credit Omni 1.2 job on the same profile, linked to the source video", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const v = await t.svc.followUpOutput(t.jobId, 0, { kind: "extend", prompt: "Chiếc thuyền trôi xa dần" });
      expect(v).toMatchObject({ profileId: t.profileId, pool: [t.profileId], pinned: true, estimate: 12, status: "queued", parentOutputId: "22222222-2222-4333-8444-555555555555" });
      expect(v.spec).toMatchObject({ mode: "video_extend", model: "omni-1.2-flash", durationSec: 4, resolution: "720p", source: { jobId: t.jobId, index: 0, itemId: ITEM, projectId: PID } });
      await expect(t.svc.followUpOutput(t.jobId, 0, { kind: "extend", prompt: "   " })).rejects.toMatchObject({ code: "invalid" });
    });

    it("AC-EXT-01/AC-EDT-01: Omni 1.1 videos cannot be extended but can be edited (Omni 1.2 Flash, priced on the source length)", async () => {
      const t = await madeVideo("omni-1.1-flash");
      await expect(t.svc.followUpOutput(t.jobId, 0, { kind: "extend", prompt: "Kéo dài" })).rejects.toThrow("Flow chỉ kéo dài được video Veo đã tạo xong");
      const v = await t.svc.followUpOutput(t.jobId, 0, { kind: "edit", prompt: "Cho trời đổ mưa nhẹ" });
      expect(v).toMatchObject({ pinned: true, parentOutputId: "22222222-2222-4333-8444-555555555555", spec: { mode: "video_edit", model: "omni-1.2-flash" } });
      expect(v.estimate).toBe((v.spec.durationSec ?? 0) * (v.spec.resolution === "720p" ? 3 : 1));
      expect(t.svc.snapshot().jobs.filter((j) => j.spec.mode === "video_edit")).toHaveLength(1);
    });

    it("AC-LIB-03: removing an item deletes its file and drops it from the library; Flow is not touched", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const OUT = "22222222-2222-4333-8444-555555555555";
      const file = path.join(t.dataDir, "v.mp4");
      fs.writeFileSync(file, "x");
      await t.svc.deleteOutputs([OUT]);
      expect(fs.existsSync(file)).toBe(false);
      expect(t.svc.snapshot().jobs.find((j) => j.id === t.jobId)!.outputs).toEqual([]);
      expect(t.store.getOutput(OUT)!.deletedAt).not.toBeNull();
      expect(t.store.getJob(t.jobId)!.flow).toEqual({ projectId: PID, outputs: [{ mediaId: MEDIA, itemId: ITEM }] });
      expect(t.svc.mediaFile("output", OUT)).toBeNull();
      await expect(t.svc.setOutputFavorite(OUT, true)).rejects.toMatchObject({ code: "not_found" });
    });

    it("AC-PRJ-06: \"Mở trong Flow\" opens the item in its profile's Chrome, never while a job drives it", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const OUT = "22222222-2222-4333-8444-555555555555";
      const url = `https://flow.google.com/project/${PID}/edit/${ITEM}`;
      expect(await t.svc.openOutputInFlow(OUT)).toEqual({ profileId: t.profileId });
      const started = FakeSession.created.at(-1)!;
      expect(started.opts.initialUrl ?? started.args.find((a) => a.startsWith("https://"))).toBe(url);
      await settle();
      expect(await t.svc.openOutputInFlow(OUT)).toEqual({ profileId: t.profileId });
      expect(FakeSession.created.at(-1)!.opened).toEqual([{ url, newTab: true }]);
      await expect(t.svc.openOutputInFlow("33333333-2222-4333-8444-555555555555")).rejects.toMatchObject({ code: "not_found" });
    });

    it("AC-LIB-04: a favourite is kept after the app is reopened", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const OUT = "22222222-2222-4333-8444-555555555555";
      await t.svc.setOutputFavorite(OUT, true);
      expect(t.svc.snapshot().jobs.find((j) => j.id === t.jobId)!.outputs[0]!.favorite).toBe(true);
      const reopened = new Store(path.join(t.dataDir, "flow-studio.db"), vault);
      expect(reopened.getOutput(OUT)!.favorite).toBe(true);
      expect(reopened.listOutputs({ limit: 10, favorite: true }).map((o) => o.id)).toEqual([OUT]);
      reopened.close();
    });

    it("AC-LIB-02: a removed file is fetched again from Flow on the same profile as a download-only job", async () => {
      const t = await madeVideo("veo-3.1-lite");
      const OUT = "22222222-2222-4333-8444-555555555555";
      const file = path.join(t.dataDir, "v.mp4");
      fs.writeFileSync(file, "x");
      const view = t.svc.snapshot().jobs.find((j) => j.id === t.jobId)!.outputs[0]!;
      expect(view).toMatchObject({ inFlow: true, variant: "original" });
      expect(view.followUps).toEqual({ extend: true, edit: true, upscale: "1080p" });
      await expect(t.svc.redownloadOutput(OUT)).rejects.toThrow("Tệp vẫn còn trên máy");
      fs.rmSync(file);
      const v = await t.svc.redownloadOutput(OUT);
      expect(v).toMatchObject({ id: t.jobId, status: "queued", profileId: t.profileId, estimate: 10 });
      const rec = t.store.getJob(t.jobId)!;
      expect(rec.flow).toEqual({ projectId: PID, outputs: [{ mediaId: MEDIA, itemId: ITEM }] });
      expect(rec.note).toContain("không tốn credit");
      // The old row comes back under the same id when the file is saved again, so follow-ups keep their link.
      expect(t.store.reviveOutput({ jobId: t.jobId, index: 0, mediaId: MEDIA, file, bytes: 20, sha256: "y", mime: "video/mp4", createdAt: 9 })).toBe(true);
      expect(t.store.getOutput(OUT)).toMatchObject({ deletedAt: null, bytes: 20 });
    });
  });

  describe("P4: characters, Studio inputs and redownload", () => {
    const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const voice = { kind: "preset" as const, preset: VOICES[0]!.id };

    it("AC-CHR-01: a character needs a staged portrait and a unique name; editing the look marks it changed", async () => {
      const t = setup();
      const portrait = await t.svc.stageImageData("ba-tu.png", PNG);
      expect(portrait).toMatchObject({ name: "ba-tu.png", bytes: PNG.length, url: `fsmedia://asset/${portrait.token}` });
      await expect(t.svc.saveCharacter({ name: "Bà Tư", personality: "", portrait: null, body: null, voice })).rejects.toMatchObject({ code: "invalid" });
      await expect(t.svc.saveCharacter({ name: "Bà Tư", personality: "", portrait: "f".repeat(32), body: null, voice })).rejects.toMatchObject({ code: "invalid", fields: { portrait: "Chọn lại ảnh chân dung" } });
      const c = await t.svc.saveCharacter({ name: "Bà Tư", personality: "Hiền, hay cười", portrait: portrait.token, body: null, voice });
      expect(c).toMatchObject({ name: "Bà Tư", portrait: { token: portrait.token }, bindings: {} });
      expect(t.svc.snapshot().characters.map((x) => x.id)).toEqual([c.id]);
      await expect(t.svc.saveCharacter({ name: "bà tư", personality: "", portrait: portrait.token, body: null, voice })).rejects.toMatchObject({ code: "invalid" });
      const edited = await t.svc.saveCharacter({ name: "Bà Tư", personality: "Nghiêm", portrait: portrait.token, body: null, voice }, c.id);
      expect(edited.id).toBe(c.id);
      expect(edited.contentHash).not.toBe(c.contentHash);
      await t.svc.deleteCharacter(c.id);
      expect(t.svc.snapshot().characters).toEqual([]);
    });

    it("AC-CHR-08: syncing to 2 profiles queues one 0-credit build per profile, pinned to it", async () => {
      const t = setup();
      await t.svc.setQueuePaused(true);
      const a = await t.svc.createProfile({ ...withProxy, name: "A", proxy: { mode: "none" } });
      const b = await t.svc.createProfile({ ...withProxy, name: "B", proxy: { mode: "none" } });
      const portrait = await t.svc.stageImageData("chu-ba.png", PNG);
      const c = await t.svc.saveCharacter({ name: "Chú Ba", personality: "", portrait: portrait.token, body: null, voice }, undefined);
      const jobs = await t.svc.syncCharacters([c.id], [a.id, b.id]);
      expect(jobs.map((j) => [j.profileId, j.pinned, j.estimate, j.spec.mode, j.origin]).sort()).toEqual(
        [
          [a.id, true, 0, "character_sync", "sync"],
          [b.id, true, 0, "character_sync", "sync"],
        ].sort(),
      );
      expect(jobs[0]!.characterIds).toEqual([c.id]);
      await t.svc.deleteCharacter(c.id);
      await expect(t.svc.syncCharacters([c.id], [a.id])).rejects.toMatchObject({ code: "not_found" });
    });

    it("Studio jobs keep their origin; a deleted @character or an unconfirmed edit video is refused before queueing", async () => {
      const t = setup();
      await t.svc.setQueuePaused(true);
      const p = await t.svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      const [j] = await t.svc.addJobs({ base: { mode: "image", model: "nano-banana-2.1", aspect: "16:9", count: 1 }, prompts: ["Phở"], profileIds: [p.id], distribute: "spread", origin: "studio" });
      expect(j!.origin).toBe("studio");
      const portrait = await t.svc.stageImageData("x.png", PNG);
      const c = await t.svc.saveCharacter({ name: "Bé Na", personality: "", portrait: portrait.token, body: null, voice });
      await t.svc.deleteCharacter(c.id);
      await expect(
        t.svc.addJobs({ base: { mode: "video_ingredients", model: "omni-1.1-flash", aspect: "16:9", count: 1, characters: [c.id] }, prompts: ["@Bé Na cười"], profileIds: [p.id], distribute: "spread" }),
      ).rejects.toMatchObject({ code: "invalid", fields: { characters: "Nhân vật không còn" } });
      const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
      const box = (ty: string, body: number[]) => [...u32(8 + body.length), ...[...ty].map((c) => c.charCodeAt(0)), ...body];
      const clip = (ms: number) => new Uint8Array([...box("ftyp", [105, 115, 111, 109, 0, 0, 2, 0]), ...box("moov", box("mvhd", [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(ms), ...new Array(80).fill(0)]))]);
      const mp4 = path.join(t.dataDir, "clip.mp4");
      fs.writeFileSync(mp4, clip(12_000));
      const v = await t.svc.stageVideo(mp4);
      expect(v).toMatchObject({ name: "clip.mp4", rightsConfirmed: false, durationMs: 12_000 });
      const edit = { base: { mode: "video_edit" as const, model: "omni-1.1-flash" as const, aspect: "16:9" as const, count: 1 as const, editVideo: v.token }, prompts: ["Đổi nền"], profileIds: [p.id], distribute: "spread" as const };
      await expect(t.svc.addJobs(edit)).rejects.toMatchObject({ fields: { editVideo: "Chưa xác nhận quyền" } });
      await t.svc.confirmAssetRights(v.token);
      expect((await t.svc.stageVideo(mp4)).rightsConfirmed).toBe(true);
      // A 75-second clip is refused by the service too, not only by the screen (AC-EDT-02).
      const long = path.join(t.dataDir, "dai.mp4");
      fs.writeFileSync(long, clip(75_000));
      const lv = await t.svc.stageVideo(long);
      expect(lv.durationMs).toBe(75_000);
      await t.svc.confirmAssetRights(lv.token);
      await expect(t.svc.addJobs({ ...edit, base: { ...edit.base, editVideo: lv.token } })).rejects.toMatchObject({ code: "invalid" });
      const txt = path.join(t.dataDir, "clip.mkv");
      fs.writeFileSync(txt, "x");
      await expect(t.svc.stageVideo(txt)).rejects.toThrow("MP4/MOV/AVI/WMV");
    });
  });

  describe("plain Chrome for signing in by hand", () => {
    const signedIn = [
      { domain: ".google.com", name: "SID" },
      { domain: ".google.com", name: "__Secure-1PSID" },
    ];

    it("opens with no control connection but still only through the forwarder, on the sign-in page", async () => {
      const { svc, forwarders } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      expect(FakeSession.created).toHaveLength(0);
      const pc = FakePlain.created[0]!;
      expect(pc.args.some((a) => a.startsWith("--remote-debugging"))).toBe(false);
      expect(pc.args).toContain("--proxy-server=http://127.0.0.1:50001");
      expect(pc.args).toContain("--lang=ja");
      expect(pc.args).toContain("--window-name=Mây Sớm");
      expect(pc.args.at(-1)).toBe(GOOGLE_SIGNIN_URL);
      const view = svc.snapshot().profiles[0]!;
      expect(view.chrome).toMatchObject({ state: "running", mode: "plain", tabs: [] });
      // The clock stays the machine's; the zone the proxy would have given is reported, not hidden.
      expect(view.network.applied).toMatchObject({ timezone: "Asia/Saigon", machineClock: true, wantedTimezone: "Asia/Tokyo", languages: ["ja-JP", "ja"] });
      expect(forwarders[0]?.closed).toBe(false);
    });

    it("still fails closed: a failing proxy never opens the plain Chrome", async () => {
      const { svc } = setup({ check: { ok: false, checkedAt: 1, error: "Proxy từ chối kết nối" } });
      const p = await svc.createProfile(withProxy);
      await expect(svc.startChrome(p.id, { mode: "plain" })).rejects.toMatchObject({ code: "proxy" });
      expect(FakePlain.created).toHaveLength(0);
    });

    it("refuses app-side control and produces no live frames", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      await expect(svc.openUrl(p.id, "https://example.com/")).rejects.toMatchObject({ code: "plain" });
      await expect(svc.tileWindows()).rejects.toMatchObject({ code: "stopped" });
      await settle();
      expect(svc.getFrame(p.id)).toBeNull();
      await svc.focusChrome(p.id);
      expect(FakePlain.created[0]?.focused).toBe(1);
    });

    it("when the user closes the window: releases the proxy and reads the session from disk", async () => {
      let cookies: { name: string; domain: string }[] = [];
      const { svc, forwarders } = setup({ cookies: () => cookies });
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      cookies = signedIn;
      FakePlain.created[0]!.exit({ code: 0, signal: null });
      await settle();
      const view = svc.snapshot().profiles[0]!;
      expect(view.chrome).toMatchObject({ state: "stopped", mode: null, error: null });
      expect(forwarders[0]?.closed).toBe(true);
      expect(view.session.state).toBe("signed_in");
    });

    it("closing from the app is graceful; a crash is an error", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      await svc.stopChrome(p.id);
      expect(FakePlain.created[0]?.stops).toBe(1);
      expect(svc.snapshot().profiles[0]?.chrome.state).toBe("stopped");
      await svc.startChrome(p.id, { mode: "plain" });
      FakePlain.created[1]!.exit({ code: 3, signal: null });
      await settle();
      expect(svc.snapshot().profiles[0]?.chrome.state).toBe("error");
    });

    it("keeps the previous session when the cookie store cannot be read (Chrome still holds it)", async () => {
      let fail = false;
      const { svc } = setup({
        cookies: () => {
          if (fail) throw new Error("database is locked");
          return signedIn;
        },
      });
      const p = await svc.createProfile(withProxy);
      expect(await svc.refreshSession(p.id)).toBe("signed_in");
      fail = true;
      expect(await svc.refreshSession(p.id)).toBe("signed_in");
      expect(svc.snapshot().profiles[0]?.session.state).toBe("signed_in");
    });

    it("an empty or missing cookie store means signed out", async () => {
      const { svc } = setup({ cookies: () => null });
      const p = await svc.createProfile(withProxy);
      expect(await svc.refreshSession(p.id)).toBe("signed_out");
    });

    it("reports a Chrome already open for the profile as busy", async () => {
      const { svc, forwarders } = setup({ plainStartError: new PlainChromeError("Hồ sơ này đang có một Chrome khác chạy", "handoff") });
      const p = await svc.createProfile(withProxy);
      await expect(svc.startChrome(p.id, { mode: "plain" })).rejects.toMatchObject({ code: "busy" });
      expect(svc.snapshot().profiles[0]?.chrome.state).toBe("error");
      expect(forwarders[0]?.closed).toBe(true);
    });

    it("a normal (controlled) launch afterwards opens Flow with the time-zone override again", async () => {
      const { svc } = setup({ cookies: () => signedIn });
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id, { mode: "plain" });
      await svc.stopChrome(p.id);
      await settle();
      await svc.startChrome(p.id);
      const s = FakeSession.created[0]!;
      expect(s.args).toContain("--remote-debugging-pipe");
      expect(s.args.some((a) => a.startsWith("--window-name"))).toBe(false);
      expect(s.opts.emulation).toEqual({ timezoneId: "Asia/Tokyo" });
      expect(s.opts.initialUrl).toBe("https://flow.google.com/");
      expect(svc.snapshot().profiles[0]?.chrome.mode).toBe("control");
    });
  });

  describe("controlling Chrome from the app's live view (Chrome stays parked inside the app)", () => {
    const click = { kind: "mouse", tabId: "T1", action: "down", x: 0.4, y: 0.6, button: "left", buttons: 1, clicks: 1, modifiers: 0 };
    const busyQueue = (svc: StudioService, id: string) =>
      vi.spyOn((svc as unknown as { queue: { view(): { paused: boolean; active: Record<string, string>; holds: Record<string, string> } } }).queue, "view").mockReturnValue({ paused: false, active: { [id]: "job-1" }, holds: {} });

    it("passes a click from the picture to the parked Chrome and refuses anything malformed", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      await svc.sendInput(p.id, click);
      await svc.sendInput(p.id, { kind: "text", tabId: "T1", text: "Xin chào" });
      expect(FakeSession.created[0]!.inputs).toEqual([click, { kind: "text", tabId: "T1", text: "Xin chào" }]);
      await expect(svc.sendInput(p.id, { ...click, x: 4 })).rejects.toThrow("Thao tác không hợp lệ");
      await expect(svc.sendInput(p.id, { kind: "key", tabId: "T1", key: "F12", modifiers: 0 })).rejects.toThrow("Thao tác không hợp lệ");
      expect(FakeSession.created[0]!.inputs).toHaveLength(2);
    });

    it("is watch-only while a generation job drives the profile", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      busyQueue(svc, p.id);
      await expect(svc.sendInput(p.id, click)).rejects.toThrow("Hồ sơ đang chạy việc tạo");
      expect(FakeSession.created[0]!.inputs).toHaveLength(0);
    });

    it("refuses input when Chrome is closed", async () => {
      const { svc } = setup();
      const p = await svc.createProfile(withProxy);
      await expect(svc.sendInput(p.id, click)).rejects.toThrow("đang tắt");
    });

    it("answers an upload button clicked from the picture with the app's own file picker", async () => {
      const picks: { multiple: boolean; title: string }[] = [];
      let answer = ["C:\\img\\a.png"];
      const { svc } = setup({ pickFiles: async (o) => (picks.push(o), answer) });
      const p = await svc.createProfile(withProxy);
      await svc.startChrome(p.id);
      const s = FakeSession.created[0]!;
      const req: FileChooserRequest = { tabId: "T1", backendNodeId: 77, multiple: true };
      s.emit("file-chooser", req);
      await settle();
      expect(picks).toEqual([{ multiple: true, title: "Chọn tệp để tải lên (Mây Sớm)" }]);
      expect(s.filled).toEqual([{ req, files: ["C:\\img\\a.png"] }]);
      answer = []; // cancelled: the page's input stays as it was
      s.emit("file-chooser", req);
      await settle();
      expect(s.filled).toHaveLength(1);
      busyQueue(svc, p.id); // a running job answers its own uploads
      s.emit("file-chooser", req);
      await settle();
      expect(picks).toHaveLength(2);
    });
  });

  describe("AC-VOI-04: voice preview", () => {
    const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(32)]);
    const fake = () =>
      vi.fn(async (voiceId: string, dir: string, o: { proxyPort: number | null }) => {
        void o;
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${voiceId}.wav`);
        fs.writeFileSync(file, wav);
        return { file, bytes: wav.length };
      });

    it("fetches a preset sample once through a profile's proxy, then plays it from this machine", async () => {
      const fetchVoice = fake();
      const { svc, forwarders, dataDir } = setup({ fetchVoice });
      await svc.createProfile(withProxy);
      const first = await svc.previewVoice("Sulafat");
      expect(first).toEqual({ voiceId: "Sulafat", url: "fsmedia://voice/Sulafat", cached: false });
      expect(fetchVoice).toHaveBeenCalledTimes(1);
      // No Chrome was open: a short-lived forwarder of that profile carried the request, then closed.
      expect(fetchVoice.mock.calls[0]![2]).toEqual({ proxyPort: 50001 });
      expect(forwarders).toHaveLength(1);
      expect(forwarders[0]).toMatchObject({ closed: true, upstream: { password: SECRET } });
      expect(svc.mediaFile("voice", "Sulafat")).toBe(path.join(dataDir, "voices", "Sulafat.wav"));
      const again = await svc.previewVoice("Sulafat");
      expect(again.cached).toBe(true);
      expect(fetchVoice).toHaveBeenCalledTimes(1);
      expect(FakeSession.created).toHaveLength(0);
    });

    it("two clicks share one download; unknown voices and paths are refused", async () => {
      const fetchVoice = fake();
      const { svc } = setup({ fetchVoice });
      await svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      const [a, b] = await Promise.all([svc.previewVoice("Kore"), svc.previewVoice("Kore")]);
      expect(a).toEqual(b);
      expect(fetchVoice).toHaveBeenCalledTimes(1);
      // A profile without proxy uses this machine's connection.
      expect(fetchVoice.mock.calls[0]![2]).toEqual({ proxyPort: null });
      await expect(svc.previewVoice("../../secrets")).rejects.toMatchObject({ code: "invalid" });
      expect(svc.mediaFile("voice", "../flow-studio.db")).toBeNull();
      expect(svc.mediaFile("voice", "Achernar")).toBeNull();
    });

    it("needs a profile, tries a second profile when the first network fails, and reports the failure", async () => {
      const none = setup({ fetchVoice: fake() });
      await expect(none.svc.previewVoice("Puck")).rejects.toMatchObject({ code: "no_profile" });

      let calls = 0;
      const flaky = vi.fn(async (voiceId: string, dir: string, o: { proxyPort: number | null }) => {
        calls++;
        if (calls === 1) throw new Error("Proxy từ chối kết nối");
        return fake()(voiceId, dir, o);
      });
      const t = setup({ fetchVoice: flaky });
      await t.svc.createProfile(withProxy);
      await t.svc.createProfile({ ...withProxy, name: "Không proxy", proxy: { mode: "none" } });
      expect(await t.svc.previewVoice("Puck")).toMatchObject({ cached: false });
      expect(flaky.mock.calls.map((c) => c[2].proxyPort)).toEqual([50001, null]);

      const down = setup({ fetchVoice: vi.fn(async () => Promise.reject(new Error("Máy chủ mẫu giọng trả mã 404"))) });
      await down.svc.createProfile({ ...withProxy, proxy: { mode: "none" } });
      await expect(down.svc.previewVoice("Puck")).rejects.toMatchObject({ code: "network", message: expect.stringContaining("404") });
      expect(down.svc.mediaFile("voice", "Puck")).toBeNull();
    });
  });
});

describe("Chrome nhẹ máy (docs/build-2.4 AC-RES-02/03)", () => {
  it("AC-RES-03: a Chrome opened by hand and left unused is closed after 10 minutes, not before", async () => {
    let t = 1_800_000_000_000;
    const { svc } = setup({ now: () => t });
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    await settle();
    t += 9 * 60_000;
    await settle();
    expect(svc.snapshot().profiles[0]!.chrome.state).toBe("running");
    t += 2 * 60_000;
    await settle();
    expect(svc.snapshot().profiles[0]!.chrome.state).toBe("stopped");
  });

  it("is never closed while someone views it, after it was brought out, or when the setting says never", async () => {
    let t = 1_800_000_000_000;
    const { svc } = setup({ now: () => t });
    const viewed = await svc.createProfile(withProxy);
    const out = await svc.createProfile({ ...withProxy, name: "Out" });
    await svc.startChrome(viewed.id);
    await svc.startChrome(out.id);
    svc.setLiveFocus(viewed.id);
    await svc.focusChrome(out.id);
    await settle();
    t += 60 * 60_000;
    await settle();
    expect(svc.snapshot().profiles.map((x) => x.chrome.state)).toEqual(["running", "running"]);
    await svc.updateSettings({ chromeIdleMin: 0 });
    svc.setLiveFocus(null);
    await settle();
    t += 60 * 60_000;
    await settle();
    expect(svc.snapshot().profiles.find((x) => x.id === viewed.id)!.chrome.state).toBe("running");
  });
});

describe("chờ nhẹ: Chrome rest, kept route, takeover (docs/build-2.1 AC-DHT-05/06/12/13)", () => {
  it("a waiting job keeps the proxy forwarder after its Chrome closes; the last lease closes it", async () => {
    const { svc, forwarders } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    const lease = svc.leaseNetwork(p.id)!;
    expect(lease.route).toEqual({ kind: "proxied", port: 50001 });
    expect(await svc.restChrome(p.id)).toBe(true);
    await settle();
    expect(svc.snapshot().profiles[0]!.chrome).toMatchObject({ state: "stopped", resting: true });
    expect(forwarders[0]!.closed).toBe(false);
    lease.release();
    expect(forwarders[0]!.closed).toBe(true);
    expect(svc.snapshot().profiles[0]!.chrome.resting).toBe(false);
    lease.release(); // twice is harmless
  });

  it("no lease when there is nothing safe to keep, direct only for a profile without proxy", async () => {
    const { svc } = setup();
    const p = await svc.createProfile(withProxy);
    expect(svc.leaseNetwork(p.id)).toBeNull(); // Chrome not running
    const d = await svc.createProfile({ name: "Direct", avatar: 2, note: "", proxy: { mode: "none" } });
    await svc.startChrome(d.id);
    expect(svc.leaseNetwork(d.id)!.route).toEqual({ kind: "direct" });
  });

  it("never rests a window the person brought out", async () => {
    const { svc } = setup();
    const p = await svc.createProfile({ ...withProxy, name: "Out" });
    await svc.startChrome(p.id);
    await svc.focusChrome(p.id); // brings the parked window onto the screen
    expect(await svc.restChrome(p.id)).toBe(false);
    expect(svc.snapshot().profiles[0]!.chrome.state).toBe("running");
  });

  it("the person opening a rested Chrome tells the waiting job (it goes back to Flow's page)", async () => {
    const { svc } = setup();
    const p = await svc.createProfile(withProxy);
    await svc.startChrome(p.id);
    const lease = svc.leaseNetwork(p.id)!;
    let told = 0;
    lease.onTakeover(() => told++);
    await svc.restChrome(p.id);
    await settle();
    await svc.startChrome(p.id);
    expect(told).toBe(1);
    lease.release();
  });
});
