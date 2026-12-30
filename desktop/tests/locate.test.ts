import { describe, expect, it } from "vitest";
import { chromeCandidates, locateChrome, readVersion } from "../src/main/chrome/locate";

describe("Chrome discovery", () => {
  it("includes stable Chrome, Canary, Chromium, and the user's Applications folder on macOS", () => {
    expect(chromeCandidates({ HOME: "/Users/me" }, "darwin")).toEqual([
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Users/me/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      "/Users/me/Applications/Chromium.app/Contents/MacOS/Chromium",
    ]);
  });

  it("uses the executable and version declared by a valid app bundle", () => {
    const app = "/tmp/Google Chrome.app";
    const binary = `${app}/Contents/MacOS/Google Chrome`;
    const existing = new Set([app, binary]);
    const reads: string[] = [];
    const result = locateChrome(app, {}, "darwin", (p) => existing.has(p), () => true, (_info, key) => {
      reads.push(key);
      return key === "CFBundleExecutable" ? "Google Chrome" : "145.0.7632.1";
    });
    expect(result).toEqual({ found: true, path: binary, version: "145.0.7632.1" });
    expect(reads).toEqual(["CFBundleExecutable", "CFBundleShortVersionString"]);
  });

  it("does not launch an app folder when its plist or executable is invalid", () => {
    const app = "/tmp/Bad.app";
    const binary = `${app}/Contents/MacOS/Chrome`;
    expect(locateChrome(app, {}, "darwin", (p) => p === app, () => true, () => null)).toEqual({ found: false, path: app, version: null });
    expect(locateChrome(app, {}, "darwin", (p) => p === app || p === binary, () => true, () => "../../outside")).toEqual({ found: false, path: app, version: null });
    expect(locateChrome(app, {}, "darwin", (p) => p === app || p === binary, () => false, (_info, key) => key === "CFBundleExecutable" ? "Chrome" : "1.2.3")).toEqual({ found: false, path: app, version: null });
  });

  it("returns the macOS app version and leaves Windows version-directory lookup intact", () => {
    const app = "/Applications/Chromium.app";
    const version = readVersion(`${app}/Contents/MacOS/Chromium`, undefined, "darwin", (_info, key) => key === "CFBundleShortVersionString" ? "144.0.7559.0" : "Chromium");
    expect(version).toBe("144.0.7559.0");
    expect(readVersion("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", (p) => p.endsWith("Application") ? ["144.0.1.0", "144.0.9.0"] : [], "win32")).toBe("144.0.9.0");
  });

  it("does not run PlistBuddy against missing app bundles", () => {
    let plistReads = 0;
    const result = locateChrome(null, { HOME: "/tmp/user" }, "darwin", () => false, () => true, () => { plistReads++; return "Chrome"; });
    expect(result.found).toBe(false);
    expect(plistReads).toBe(0);
  });
});
