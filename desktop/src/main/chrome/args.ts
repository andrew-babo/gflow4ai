/**
 * Chrome command line for one profile (AC-PRF-05). Pure so it is unit-tested.
 *
 * - Always a non-default `--user-data-dir` (Chrome 136+ ignores debugging switches on the default dir).
 * - Control mode: CDP only over `--remote-debugging-pipe` — never an open TCP debugging port.
 *   Plain mode (`control: false`, for signing in by hand): no debugging switch of any kind, and none of the
 *   live-thumbnail tweaks either — the same command line a person's own Chrome shortcut would have, plus the
 *   profile's proxy, WebRTC policy, language and window name.
 * - Proxy only through the profile's loopback forwarder; WebRTC may not bypass it, and Chrome's own
 *   proxied page host names are passed to the forwarder. Chrome's global resolver is left unchanged:
 *   `--host-resolver-rules` was removed at the user's request because it triggers Chrome's warning bar.
 * - No automation switches (`--enable-automation`, `--headless`, …) — this is a normal, user-visible Chrome.
 */
import path from "node:path";

export interface ChromeLaunchSpec {
  userDataDir: string;
  /** Loopback forwarder "127.0.0.1:<port>", or null for a profile that deliberately has no proxy. */
  proxyServer: string | null;
  /** http(s) page, or "about:blank" when the session navigates after applying the time zone. */
  startUrl: string;
  windowSize?: { width: number; height: number } | undefined;
  /** Chrome display language (also the Intl locale of pages); mirrors Local State `intl.app_locale`. */
  lang?: string | null | undefined;
  windowPosition?: { x: number; y: number } | undefined;
  /** false = plain Chrome with no control connection. Default true. */
  control?: boolean | undefined;
  /** Override for platform-specific switches in pure argument tests. */
  platform?: NodeJS.Platform | undefined;
  /** Window title shown in the taskbar / Alt+Tab, so each profile's window is recognisable. */
  windowName?: string | undefined;
}

/** Switches that must never appear: they open debugging to other processes or mark the browser as automated. */
export const FORBIDDEN_SWITCHES = [
  "--remote-debugging-port",
  "--remote-debugging-address",
  "--enable-automation",
  "--headless",
  "--disable-web-security",
  "--no-sandbox",
  "--proxy-bypass-list",
  "--load-extension",
] as const;

const LOOPBACK = /^127\.0\.0\.1:(\d{1,5})$/;

/** Letters (any script), digits, spaces and a few separators; at most 60 characters. */
export function safeWindowName(name: string | undefined): string | null {
  if (!name) return null;
  const clean = [...name.normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ·\-_().,#&+]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 60).join("").trim();
  return clean || null;
}

export function isSafeStartUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export function buildChromeArgs(spec: ChromeLaunchSpec): string[] {
  if (!path.isAbsolute(spec.userDataDir) && !path.win32.isAbsolute(spec.userDataDir)) {
    throw new Error("userDataDir must be absolute");
  }
  if (spec.startUrl !== "about:blank" && !isSafeStartUrl(spec.startUrl)) throw new Error("startUrl must be http(s)");

  const control = spec.control !== false;
  const platform = spec.platform ?? process.platform;
  const args = [`--user-data-dir=${spec.userDataDir}`];
  if (control) args.push("--remote-debugging-pipe");
  args.push("--no-first-run", "--no-default-browser-check");
  // Keep live thumbnails rendering when the window is covered by another window (control mode only).
  if (control) {
    if (platform === "win32") args.push("--disable-features=CalculateNativeWinOcclusion");
    args.push("--disable-backgrounding-occluded-windows");
  }

  if (spec.proxyServer !== null) {
    const m = LOOPBACK.exec(spec.proxyServer);
    const port = m ? Number(m[1]) : 0;
    if (!m || port < 1 || port > 65535) throw new Error("proxyServer must be the loopback forwarder");
    args.push(`--proxy-server=http://${spec.proxyServer}`, "--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
  }

  if (spec.lang) {
    if (!/^[a-z]{2,3}(-[A-Z0-9]{2,3})?$/.test(spec.lang)) throw new Error("invalid lang");
    args.push(`--lang=${spec.lang}`);
  }
  if (spec.windowSize) args.push(`--window-size=${Math.round(spec.windowSize.width)},${Math.round(spec.windowSize.height)}`);
  if (spec.windowPosition) args.push(`--window-position=${Math.round(spec.windowPosition.x)},${Math.round(spec.windowPosition.y)}`);
  const name = safeWindowName(spec.windowName);
  if (name) args.push(`--window-name=${name}`);

  args.push(spec.startUrl);

  for (const a of args) {
    if (FORBIDDEN_SWITCHES.some((f) => a === f || a.startsWith(`${f}=`))) throw new Error(`forbidden switch ${a}`);
  }
  return args;
}
