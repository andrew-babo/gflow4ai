/**
 * Flow Studio — Electron main process.
 * Single instance; serves the renderer from app://bundle; owns store, vault, proxies and Chrome sessions.
 */
import { setTaskbarHidden } from "./chrome/taskbar";
import { macWindow } from "./chrome/macWindow";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, protocol, safeStorage, screen, session as electronSession, shell } from "electron";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { EVENT_FRAME, EVENT_SNAPSHOT, INVOKE_CHANNELS } from "../shared/channels";
import { locateChrome } from "./chrome/locate";
import { PlainChrome } from "./chrome/plain";
import { ChromeSession } from "./chrome/session";
import { APP_ORIGIN, handleInvoke, type IpcExtras } from "./ipc";
import { createLogger } from "./logger";
import { parseUpdateManifest, UPDATE_MANIFEST_URL } from "../../../src/studio/domain/update";
import { checkThroughForwarder } from "./proxy/check";
import { startForwarder } from "./proxy/forwarder";
import { runSelfTest } from "./selftest";
import { StudioService } from "./service";
import { Store } from "./store";
import { safeStorageVault } from "./vault";
import { createElectronLogoEngine, engineAvailable, LOGO_SCHEME_PRIVILEGES } from "./media/logoEngine";

const LOGO_ENGINE_DIR = path.join(__dirname, "logo-engine");
/** Self-test only: `--self-test-logo-window=hidden|parked` checks the other ways the engine window can render. */
function logoWindowMode(): "offscreen" | "hidden" | "parked" {
  const v = SELF_TEST ? process.argv.find((a) => a.startsWith("--self-test-logo-window="))?.split("=")[1] : undefined;
  return v === "hidden" || v === "parked" ? v : "offscreen";
}

const VERSION = process.env.FLOW_STUDIO_VERSION ?? "0.0.0-dev";
const MAC = process.platform === "darwin";
const RENDERER_DIR = path.join(__dirname, "renderer");
const DEV_URL = !app.isPackaged ? (process.env.FLOW_STUDIO_DEV_URL ?? null) : null;
const DEV_ORIGIN = DEV_URL ? new URL(DEV_URL).origin : null;
const SELF_TEST = process.argv.find((a) => a.startsWith("--self-test") && !a.startsWith("--self-test-proxy") && !a.startsWith("--self-test-logo") && a !== "--self-test-logo-only");
/** Optional file with real proxy lines (one per line) for the self-test; read once and deleted. */
const SELF_TEST_PROXY = process.argv.find((a) => a.startsWith("--self-test-proxy="))?.slice("--self-test-proxy=".length);
/** Optional folder of real Flow videos for the self-test's logo-removal steps. */
const SELF_TEST_LOGO = process.argv.find((a) => a.startsWith("--self-test-logo="))?.slice("--self-test-logo=".length);
const CANVAS = "#F3F5F9";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: fsmedia:; media-src fsmedia:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const MEDIA_MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".mp4": "video/mp4", ".wav": "audio/wav", ".mov": "video/quicktime", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv" };

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

protocol.registerSchemesAsPrivileged([
  { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
  // corsEnabled: the renderer draws a video's last frame onto a canvas ("Dùng làm khung đầu"); responses allow only app://bundle.
  { scheme: "fsmedia", privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
  // "Xoá logo Gemini": the bundled engine's page, served only to its own hidden window (media/logoEngine.ts).
  LOGO_SCHEME_PRIVILEGES,
]);

if (!SELF_TEST && !app.requestSingleInstanceLock()) {
  app.quit();
}

if (SELF_TEST) {
  app.setPath("userData", fs.mkdtempSync(path.join(app.getPath("temp"), "flow-studio-selftest-")));
  // The self-test window is often behind the user's own app window; it must keep rendering to be measured.
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
  app.commandLine.appendSwitch("disable-renderer-backgrounding");
  if (process.platform === "win32") app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
}
const dataDir = app.getPath("userData");
const log = createLogger(path.join(dataDir, "logs"), !!SELF_TEST);

let win: BrowserWindow | null = null;
let service: StudioService | null = null;
let quitting = false;

function serveRenderer() {
  protocol.handle("app", async (req) => {
    const u = new URL(req.url);
    if (u.host !== "bundle") return new Response("Not found", { status: 404 });
    let rel = decodeURIComponent(u.pathname);
    if (rel === "/" || rel === "") rel = "/index.html";
    const file = path.normalize(path.join(RENDERER_DIR, rel));
    if (!file.startsWith(RENDERER_DIR + path.sep)) return new Response("Forbidden", { status: 403 });
    try {
      const data = await fs.promises.readFile(file);
      return new Response(new Uint8Array(data), {
        headers: {
          "content-type": MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
          "content-security-policy": CSP,
          "x-content-type-options": "nosniff",
          "cache-control": "no-cache",
        },
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

/**
 * Library media for the renderer: fsmedia://output/<id>, fsmedia://asset/<token> and fsmedia://voice/<preset> map to files the app itself
 * saved (looked up in the store — no path ever comes from the URL). Range requests let videos seek.
 */
function serveMedia(svc: StudioService) {
  protocol.handle("fsmedia", async (req) => {
    const u = new URL(req.url);
    const file = svc.mediaFile(u.host, decodeURIComponent(u.pathname.replace(/^\//, "")));
    if (!file) return new Response("Not found", { status: 404 });
    let size: number;
    try {
      size = (await fs.promises.stat(file)).size;
    } catch {
      return new Response("Not found", { status: 404 });
    }
    const type = MEDIA_MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get("range") ?? "");
    let start = 0;
    let end = size - 1;
    if (m && (m[1] || m[2])) {
      if (m[1]) {
        start = Number(m[1]);
        if (m[2]) end = Math.min(Number(m[2]), size - 1);
      } else {
        start = Math.max(0, size - Number(m[2]));
      }
      if (start > end || start >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
    }
    const partial = !!(m && (m[1] || m[2]));
    const body = Readable.toWeb(fs.createReadStream(file, { start, end })) as unknown as ReadableStream;
    return new Response(body, {
      status: partial ? 206 : 200,
      headers: {
        "content-type": type,
        "content-length": String(end - start + 1),
        "accept-ranges": "bytes",
        ...(partial ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
        "cache-control": "no-cache",
        "x-content-type-options": "nosniff",
        // Only the app's own renderer may read the pixels (canvas capture of a video's last frame).
        "access-control-allow-origin": APP_ORIGIN,
      },
    });
  });
}

function createService(): StudioService {
  const vault = safeStorageVault(safeStorage);
  fs.mkdirSync(dataDir, { recursive: true });
  const store = new Store(path.join(dataDir, "flow-studio.db"), vault);
  return new StudioService({
    dataDir,
    store,
    vault,
    version: VERSION,
    platform: `${process.platform}-${process.arch}`,
    locateChrome: (override) => locateChrome(override),
    createSession: (chromePath, args, o) => new ChromeSession({ chromePath, args, spawn, emulation: o.emulation, initialUrl: o.initialUrl, env: o.env }),
    createPlain: (chromePath, args, o) => new PlainChrome({ chromePath, args, spawn, exec: (f, a, eo, cb) => execFile(f, a, { ...eo, encoding: "utf8" }, (err, out, errOut) => cb(err, String(out), String(errOut))), env: o.env }),
    startForwarder,
    checkVia: (port) => checkThroughForwarder(port),
    getWorkArea: () => screen.getPrimaryDisplay().workArea,
    setTaskbarHidden: process.platform === "win32" ? setTaskbarHidden : undefined,
    setProfileHidden: MAC ? (pid, hide) => macWindow(pid, hide ? "hide" : "show") : undefined,
    getDisplays: () => {
      const primary = screen.getPrimaryDisplay();
      return [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.bounds);
    },
    defaultLibraryDir: path.join(app.getPath("documents"), "Flow Studio"),
    logoEngine: engineAvailable(LOGO_ENGINE_DIR) ? createElectronLogoEngine({ dir: LOGO_ENGINE_DIR, log, mode: logoWindowMode() }) : null,
    async pickFiles({ multiple, title }) {
      const r = await dialog.showOpenDialog(win ?? undefined!, {
        title,
        properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
        filters: [
          { name: "Ảnh và video", extensions: ["jpg", "jpeg", "png", "webp", "gif", "mp4", "mov", "webm"] },
          { name: "Mọi tệp", extensions: ["*"] },
        ],
      });
      return r.canceled ? [] : r.filePaths;
    },
    log,
  });
}

function registerIpc(svc: StudioService) {
  const extras: IpcExtras = {
    async checkUpdate() {
      // The current manifest only advertises the Windows installer.
      if (MAC) return null;
      try {
        const r = await net.fetch(UPDATE_MANIFEST_URL, { signal: AbortSignal.timeout(10_000), cache: "no-store" });
        if (!r.ok) return null;
        return parseUpdateManifest(await r.json());
      } catch {
        return null;
      }
    },
    async pickChromePath() {
      const r = await dialog.showOpenDialog(win ?? undefined!, {
        title: MAC ? "Chọn Google Chrome, Chrome Canary hoặc Chromium" : "Chọn chrome.exe",
        properties: ["openFile"],
        filters: process.platform === "win32" ? [{ name: "Google Chrome", extensions: ["exe"] }] : [],
      });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    async openDataDir() {
      await shell.openPath(dataDir);
    },
    async pickImages(multiple) {
      const r = await dialog.showOpenDialog(win ?? undefined!, {
        title: "Chọn ảnh",
        properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
        filters: [{ name: "Ảnh", extensions: ["jpg", "jpeg", "png", "webp"] }],
      });
      return r.canceled ? [] : r.filePaths;
    },
    async pickVideo() {
      const r = await dialog.showOpenDialog(win ?? undefined!, {
        title: "Chọn video cần sửa",
        properties: ["openFile"],
        filters: [{ name: "Video (MP4, MOV, AVI, WMV)", extensions: ["mp4", "mov", "avi", "wmv"] }],
      });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    async pickDirectory() {
      const r = await dialog.showOpenDialog(win ?? undefined!, { title: "Chọn thư mục lưu kết quả", properties: ["openDirectory", "createDirectory"] });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    async openPath(file) {
      const err = await shell.openPath(file);
      if (err) throw new Error(err);
    },
    showItem(file) {
      shell.showItemInFolder(file);
    },
    async pickSavePath(defaultName) {
      const r = await dialog.showSaveDialog(win ?? undefined!, {
        title: "Lưu bộ hướng dẫn agent",
        defaultPath: path.join(app.getPath("documents"), defaultName),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      return r.canceled || !r.filePath ? null : r.filePath;
    },
  };
  for (const ch of INVOKE_CHANNELS) {
    ipcMain.handle(ch, (event, payload) =>
      handleInvoke(svc, extras, ch, event.senderFrame?.url, payload, DEV_ORIGIN, (e, channel) => log("error", "ipc handler failed", { channel, error: e instanceof Error ? e.stack : String(e) })),
    );
  }
  svc.on("snapshot", (s) => win?.webContents.send(EVENT_SNAPSHOT, s));
  svc.on("frame", (f) => win?.webContents.send(EVENT_FRAME, f));
}

function hardenSessions() {
  const ses = electronSession.defaultSession;
  // Only "copy to clipboard" (Settings → API keys, MCP config) for our own renderer; everything else is denied.
  const ownPage = (url: string | undefined) => !!url && (url.startsWith(`${APP_ORIGIN}/`) || url === APP_ORIGIN || (!!DEV_ORIGIN && url.startsWith(DEV_ORIGIN)));
  ses.setPermissionRequestHandler((_wc, perm, cb, details) => cb(perm === "clipboard-sanitized-write" && ownPage(details.requestingUrl)));
  ses.setPermissionCheckHandler((_wc, perm, origin) => perm === "clipboard-sanitized-write" && ownPage(origin));
}

function createWindow(opts: { show?: boolean } = {}) {
  const iconPath = path.join(__dirname, "icon.png");
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    title: "Flow Studio",
    backgroundColor: CANVAS,
    ...(fs.existsSync(iconPath) ? { icon: nativeImage.createFromPath(iconPath) } : {}),
    ...(MAC ? {} : {
      titleBarStyle: "hidden" as const,
      titleBarOverlay: { color: CANVAS, symbolColor: "#3C4043", height: 40 },
    }),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, url) => {
    if (!url.startsWith(`${APP_ORIGIN}/`) && !(DEV_ORIGIN && url.startsWith(DEV_ORIGIN))) e.preventDefault();
  });
  wc.on("render-process-gone", (_e, d) => log("error", "renderer gone", { reason: d.reason, exitCode: d.exitCode }));
  if (opts.show !== false) win.once("ready-to-show", () => win?.show());
  win.on("closed", () => {
    win = null;
  });
  void win.loadURL(DEV_URL ?? `${APP_ORIGIN}/index.html`);
  return win;
}

async function main() {
  await app.whenReady();
  Menu.setApplicationMenu(MAC ? Menu.buildFromTemplate([
    { role: "appMenu" }, { role: "fileMenu" }, { role: "editMenu" }, { role: "windowMenu" },
  ]) : null);
  serveRenderer();
  hardenSessions();

  try {
    service = createService();
  } catch (e) {
    log("error", "startup failed", { error: e instanceof Error ? e.stack : String(e) });
    dialog.showErrorBox("Flow Studio không mở được dữ liệu", `${e instanceof Error ? e.message : String(e)}\n\nThư mục dữ liệu: ${dataDir}`);
    app.exit(1);
    return;
  }
  registerIpc(service);
  serveMedia(service);
  log("info", "app started", { version: VERSION, electron: process.versions.electron, node: process.versions.node, selfTest: !!SELF_TEST });

  if (SELF_TEST) {
    const reportArg = SELF_TEST.includes("=") ? SELF_TEST.slice(SELF_TEST.indexOf("=") + 1) : path.join(process.cwd(), "selftest-report");
    const w = createWindow({ show: true });
    const code = await runSelfTest({ service, window: w, reportDir: reportArg, dataDir, log, localOnly: SELF_TEST.split("=")[0] === "--self-test-local", realProxyFile: SELF_TEST_PROXY, logoDir: SELF_TEST_LOGO, logoOnly: process.argv.includes("--self-test-logo-only") }).catch((e) => {
      log("error", "self-test crashed", { error: e instanceof Error ? e.stack : String(e) });
      return 2;
    });
    await service.shutdown();
    app.exit(code);
    return;
  }

  createWindow();
  const showStudio = () => {
    if (quitting) return;
    if (!win) createWindow();
    else {
      if (win.isMinimized()) win.restore();
      if (MAC) win.show();
      win.focus();
    }
  };
  app.on("second-instance", showStudio);
  if (MAC) app.on("activate", showStudio);
}

app.on("window-all-closed", () => {
  if (!SELF_TEST && !MAC) app.quit();
});

app.on("before-quit", (e) => {
  if (quitting || !service || SELF_TEST) return;
  e.preventDefault();
  quitting = true;
  // Close every profile's Chrome cleanly (cookies flushed) before exiting.
  const svc = service;
  // Allow the macOS CDP close and signal escalation to finish before exiting.
  void Promise.race([svc.shutdown(), new Promise((r) => setTimeout(r, MAC ? 15_000 : 8000))]).finally(() => {
    // The remote tunnel never outlives the app (AC-RMT-12), even when shutdown ran out of time.
    svc.api.killNow();
    app.exit(0);
  });
});

process.on("uncaughtException", (e) => log("error", "uncaught", { error: e.stack ?? String(e) }));
process.on("unhandledRejection", (e) => log("error", "unhandled rejection", { error: e instanceof Error ? e.stack : String(e) }));

void main();
