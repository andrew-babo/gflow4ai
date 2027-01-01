/** Finds an installed Chrome Stable (never Electron's Chromium) and reads its version from the install folder. */
import fs, { constants } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export interface ChromeInstall {
  found: boolean;
  path: string | null;
  version: string | null;
}

export function chromeCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"], "C:\\Program Files", "C:\\Program Files (x86)"].filter(
      (r): r is string => !!r,
    );
    return [...new Set(roots.map((r) => path.win32.join(r, "Google", "Chrome", "Application", "chrome.exe")))];
  }
  if (platform === "darwin") {
    const apps = ["/Applications", env.HOME ? path.posix.join(env.HOME, "Applications") : null].filter((x): x is string => !!x);
    return apps.flatMap((root) => [
      "Google Chrome",
      "Google Chrome Canary",
      "Chromium",
    ].map((name) => path.posix.join(root, `${name}.app`, "Contents", "MacOS", name)));
  }
  return ["/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/opt/google/chrome/chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
}

const VERSION_DIR = /^\d+\.\d+\.\d+\.\d+$/;

function macAppPath(exe: string): string | null {
  const parts = path.posix.resolve(exe).split("/");
  const index = parts.findIndex((part) => part.endsWith(".app"));
  return index < 0 ? null : path.posix.join("/", ...parts.slice(1, index + 1));
}

type PlistReader = (info: string, key: "CFBundleExecutable" | "CFBundleShortVersionString") => string | null;

const plistString: PlistReader = (info, key) => {
  try {
    const value = execFileSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, info], { encoding: "utf8", timeout: 2000 }).trim();
    return value || null;
  } catch {
    return null;
  }
};

function readMacBundle(exe: string, readPlist: PlistReader = plistString): { executable: string; version: string | null } | null {
  const app = macAppPath(exe);
  if (!app) return null;
  const info = path.posix.join(app, "Contents", "Info.plist");
  const executable = readPlist(info, "CFBundleExecutable");
  if (!executable || path.posix.basename(executable) !== executable || executable === "." || executable === "..") return null;
  return {
    executable: path.posix.join(app, "Contents", "MacOS", executable),
    version: readPlist(info, "CFBundleShortVersionString"),
  };
}

function executableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 4; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Chrome on Windows keeps "Application\\<version>\\" next to chrome.exe. */
export function readVersion(
  exe: string,
  readdir: (p: string) => string[] = (p) => fs.readdirSync(p),
  platform = process.platform,
  readPlist: PlistReader = plistString,
): string | null {
  if (platform === "darwin") return readMacBundle(exe, readPlist)?.version ?? null;
  try {
    const parent = platform === "win32" ? path.win32.dirname(exe) : path.dirname(exe);
    const dirs = readdir(parent).filter((d) => VERSION_DIR.test(d));
    return dirs.sort(cmpVersion).at(-1) ?? null;
  } catch {
    return null;
  }
}

export function locateChrome(
  override: string | null,
  env = process.env,
  platform = process.platform,
  exists: (p: string) => boolean = (p) => fs.existsSync(p),
  executable: (p: string) => boolean = executableFile,
  readPlist: PlistReader = plistString,
): ChromeInstall {
  const list = override ? [override] : chromeCandidates(env, platform);
  for (const candidate of list) {
    if (platform === "darwin") {
      const app = macAppPath(candidate);
      if (app && exists(app)) {
        const bundle = readMacBundle(candidate, readPlist);
        if (!bundle || !exists(bundle.executable) || !executable(bundle.executable)) continue;
        return { found: true, path: bundle.executable, version: bundle.version };
      }
      if (app || !exists(candidate) || !executable(candidate)) continue;
      return { found: true, path: candidate, version: readVersion(candidate, undefined, platform, readPlist) };
    }
    if (exists(candidate)) return { found: true, path: candidate, version: readVersion(candidate, undefined, platform) };
  }
  return { found: false, path: override, version: null };
}
