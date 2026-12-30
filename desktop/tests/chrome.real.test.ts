/**
 * Real-browser check of the network identity (runs only when FS_CHROME points at a Chrome/Chromium binary):
 * the production ChromeSession + args + prefs against a local fake proxy. The page's own first script must
 * already see the profile's time zone, locale and languages, its worker too, and host names must reach the
 * proxy even for names that do not resolve locally. This does not assert Chrome has no background DNS.
 */
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChromeArgs } from "../src/main/chrome/args";
import { prepareChromePrefs } from "../src/main/chrome/prefs";
import { ChromeSession } from "../src/main/chrome/session";
import { readCookieNames } from "../src/main/chrome/cookies";
import { PlainChrome } from "../src/main/chrome/plain";
import { readMacProcessCommandLine } from "../src/main/chrome/process";

const CHROME = process.env.FS_CHROME;
const PAGE = `<!doctype html><title>loading</title><script>
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone, loc = Intl.DateTimeFormat().resolvedOptions().locale, langs = navigator.languages;
const w = new Worker(URL.createObjectURL(new Blob(["postMessage(Intl.DateTimeFormat().resolvedOptions().timeZone)"])));
w.onmessage = (e) => { document.title = JSON.stringify({ tz, loc, langs, workerTz: e.data, host: location.host }); };
</script>`;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function processCommandLine(pid: number): Promise<string> {
  if (process.platform === "darwin") return readMacProcessCommandLine(pid);
  if (process.platform === "linux") return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  if (process.platform === "win32") {
    return new Promise((resolve) => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}').CommandLine`], { windowsHide: true, timeout: 5000 }, (error, stdout) => resolve(error ? "" : String(stdout).trim())));
  }
  return "";
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function titleOf(s: ChromeSession, host: string): Promise<Record<string, unknown>> {
  let last: unknown = null;
  for (let i = 0; i < 100; i++) {
    await s.refreshActive().catch(() => {});
    last = await s.debugEvaluate("document.title").catch(() => null);
    if (typeof last === "string" && last.startsWith("{")) {
      const o = JSON.parse(last) as Record<string, unknown>;
      if (o.host === host) return o;
    }
    await wait(150);
  }
  throw new Error(`page ${host} never reported (last title: ${String(last)})`);
}

describe.skipIf(!CHROME)("real Chrome: time zone / language / DNS follow the profile", () => {
  it("applies everything before the first page script and follows a live change", async () => {
    const seen: { url: string; lang: string }[] = [];
    // A fake HTTP proxy: answers every absolute-URL request itself (Chrome never resolves the name).
    const proxy = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "", lang: String(req.headers["accept-language"] ?? "") });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise((r) => proxy.close(r)));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-real-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    await prepareChromePrefs(dir, { languages: ["ja-JP", "ja"], uiLocale: "ja", proxied: true });
    const args = buildChromeArgs({ userDataDir: dir, proxyServer: `127.0.0.1:${(proxy.address() as AddressInfo).port}`, startUrl: "about:blank", lang: "ja" });
    // One renderer process for all tabs: the hardest case for a per-process override (see session.ts).
    args.splice(-1, 0, "--headless=new", "--renderer-process-limit=1", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []));
    if (!CHROME) throw new Error("FS_CHROME is required");
    const s = new ChromeSession({
      chromePath: CHROME, args, spawn,
      emulation: { timezoneId: "Asia/Tokyo", ...(process.platform === "darwin" ? { locale: "ja" } : {}) },
      initialUrl: "http://flow-check.invalid/", env: { LANGUAGE: "ja" },
    });
    cleanups.push(() => s.stop(3000).catch(() => {}));
    await s.start();

    const first = await titleOf(s, "flow-check.invalid");
    expect(first).toMatchObject({ tz: "Asia/Tokyo", loc: "ja", workerTz: "Asia/Tokyo" });
    expect((first.langs as string[])[0]).toBe("ja-JP");
    expect(seen.find((x) => x.url.startsWith("http://flow-check.invalid/"))?.lang).toMatch(/^ja-JP,ja/);

    // A tab opened later is paused at creation and gets the same values.
    await s.openUrl("http://second.invalid/", true);
    expect(await titleOf(s, "second.invalid")).toMatchObject({ tz: "Asia/Tokyo", loc: "ja", workerTz: "Asia/Tokyo" });

    // Closing the tab that holds the shared process's override must not drop the others to the machine's zone.
    await s.openUrl("http://flow-check.invalid/again", true);
    await titleOf(s, "flow-check.invalid");
    const holder = s.listTabs()[0];
    if (!holder) throw new Error("No holder tab");
    await s.closeTab(holder.id);
    // Target.closeTarget acknowledges the request before Chrome emits targetDestroyed.
    await vi.waitFor(() => expect(s.listTabs().some((tab) => tab.id === holder.id)).toBe(false), { timeout: 10_000 });
    expect(s.listTabs()).toHaveLength(2);
    for (const t of s.listTabs()) {
      await s.activateTab(t.id);
      expect(await s.debugEvaluate("Intl.DateTimeFormat().resolvedOptions().timeZone")).toBe("Asia/Tokyo");
      expect(await s.debugEvaluate("Intl.DateTimeFormat().resolvedOptions().locale")).toBe("ja");
    }
    expect(s.reapplyCount).toBeGreaterThan(0);

    // Rotating exit moved: the running Chrome's clock follows.
    expect(await s.setEmulation({ timezoneId: "America/Los_Angeles" })).toBeGreaterThan(0);
    expect(await s.debugEvaluate("Intl.DateTimeFormat().resolvedOptions().timeZone")).toBe("America/Los_Angeles");
    expect(s.emulationMissCount).toBe(0);
  }, 60_000);
});

describe.skipIf(!CHROME)("real Chrome: plain sign-in mode", () => {
  it("runs with no debugging switch, still only through the proxy, and saves cookies on a graceful close", async () => {
    const seen: { url: string; lang: string }[] = [];
    const proxy = http.createServer((req, res) => {
      seen.push({ url: req.url ?? "", lang: String(req.headers["accept-language"] ?? "") });
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": "SID=plain-test-value; Max-Age=86400; Path=/" });
      res.end(`<!doctype html><script>fetch("/report?tz=" + encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone) + "&lang=" + navigator.languages[0])</script>`);
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise((r) => proxy.close(r)));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-plain-"));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    await prepareChromePrefs(dir, { languages: ["ja-JP", "ja"], uiLocale: "ja", proxied: true });
    const args = buildChromeArgs({ userDataDir: dir, proxyServer: `127.0.0.1:${(proxy.address() as AddressInfo).port}`, startUrl: "http://plain-signin.invalid/", lang: "ja", control: false, windowName: "Kiểm thử" });
    args.splice(-1, 0, "--headless=new", ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []));
    if (!CHROME) throw new Error("FS_CHROME is required");
    const c = new PlainChrome({ chromePath: CHROME, args, spawn, exec: (f, a, o, cb) => execFile(f, a, { ...o, encoding: "utf8" }, (e, out, err) => cb(e, String(out), String(err))), env: { LANGUAGE: "ja" }, settleMs: 1500 });
    cleanups.push(() => c.stop(3000).catch(() => {}));
    await c.start();

    const cmd = (await processCommandLine(c.pid!)).split(/\s+/);
    expect(cmd.join(" ")).toContain("--user-data-dir=");
    expect(cmd.some((a) => a.startsWith("--remote-debugging"))).toBe(false);
    const report = await vi.waitFor(() => {
      const r = seen.find((x) => x.url.includes("/report?"));
      if (!r) throw new Error("page never reported through the proxy");
      return new URL(r.url);
    }, { timeout: 30_000, interval: 100 });
    // Languages follow the profile; the clock is the machine's (no control connection to change it).
    expect(report.searchParams.get("lang")).toBe("ja-JP");
    expect(report.searchParams.get("tz")).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(seen.find((x) => x.url === "http://plain-signin.invalid/")?.lang).toMatch(/^ja-JP,ja/);

    const e = await c.stop(8000);
    expect(e.requested).toBe(true);
    if (process.platform === "darwin") expect(e).toMatchObject({ code: 0, signal: null });
    const names = readCookieNames(dir) ?? [];
    expect(names).toContainEqual({ domain: "plain-signin.invalid", name: "SID" });
    expect(JSON.stringify(names)).not.toContain("plain-test-value");
  }, 60_000);
});

