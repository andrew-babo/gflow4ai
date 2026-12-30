import { describe, expect, it } from "vitest";
import { buildChromeArgs, FORBIDDEN_SWITCHES, safeWindowName } from "../src/main/chrome/args";

const dir = "C:\\Users\\me\\AppData\\Roaming\\Flow Studio\\profiles\\0c4f6a52-6f1e-4d1c-9d1e-2b1f1a0b9c11";

describe("buildChromeArgs (AC-PRF-05)", () => {
  it("uses its own user-data-dir and the debugging pipe, never a port", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: "127.0.0.1:51234", startUrl: "https://labs.google/fx/vi/tools/flow" });
    expect(a).toContain(`--user-data-dir=${dir}`);
    expect(a).toContain("--remote-debugging-pipe");
    expect(a.some((x) => x.startsWith("--remote-debugging-port"))).toBe(false);
    for (const f of FORBIDDEN_SWITCHES) expect(a.some((x) => x === f || x.startsWith(`${f}=`))).toBe(false);
  });

  it("keeps the occlusion workaround specific to Windows", () => {
    const windows = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "about:blank", platform: "win32" });
    const mac = buildChromeArgs({ userDataDir: "/Users/me/Library/Application Support/Flow Studio/profile", proxyServer: null, startUrl: "about:blank", platform: "darwin" });
    expect(windows).toContain("--disable-features=CalculateNativeWinOcclusion");
    expect(mac).not.toContain("--disable-features=CalculateNativeWinOcclusion");
    expect(mac).toContain("--disable-backgrounding-occluded-windows");
  });

  it("routes traffic only through the loopback forwarder and blocks WebRTC leaks", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: "127.0.0.1:51234", startUrl: "https://example.com/" });
    expect(a).toContain("--proxy-server=http://127.0.0.1:51234");
    expect(a).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(a.at(-1)).toBe("https://example.com/");
  });

  it("omits the warning-causing resolver flag without hiding warnings or dropping the proxy", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: "127.0.0.1:51234", startUrl: "about:blank" });
    expect(a.some((x) => x.startsWith("--host-resolver-rules"))).toBe(false);
    expect(a.some((x) => x.startsWith("--test-type") || x.startsWith("--disable-infobars"))).toBe(false);
    expect(a).toContain("--proxy-server=http://127.0.0.1:51234");
    expect(a).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(a.at(-1)).toBe("about:blank");
    const none = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "https://example.com/" });
    expect(none.some((x) => x.startsWith("--host-resolver-rules"))).toBe(false);
  });

  it("has no proxy switch for a profile without proxy", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "https://example.com/" });
    expect(a.some((x) => x.startsWith("--proxy-server"))).toBe(false);
  });

  it("only adds a window size when asked (a remembered window keeps its own placement)", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "https://example.com/" });
    expect(a.some((x) => x.startsWith("--window-size"))).toBe(false);
    const b = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "https://example.com/", windowSize: { width: 1280, height: 860 } });
    expect(b).toContain("--window-size=1280,860");
  });

  it("refuses a non-loopback proxy, which would bypass the forwarder", () => {
    expect(() => buildChromeArgs({ userDataDir: dir, proxyServer: "1.2.3.4:8080", startUrl: "https://example.com/" })).toThrow();
    expect(() => buildChromeArgs({ userDataDir: dir, proxyServer: "user:pass@127.0.0.1:8080", startUrl: "https://example.com/" })).toThrow();
  });

  it("refuses relative data dirs and non-http start pages", () => {
    expect(() => buildChromeArgs({ userDataDir: "profiles/a", proxyServer: null, startUrl: "https://example.com/" })).toThrow();
    expect(() => buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "javascript:alert(1)" })).toThrow();
    expect(() => buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "file:///C:/Windows/win.ini" })).toThrow();
  });
});

describe("plain Chrome for signing in by hand", () => {
  it("has no control connection or live-thumbnail switches, but keeps proxy, WebRTC policy and language", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: "127.0.0.1:51234", startUrl: "https://accounts.google.com/", lang: "en-US", control: false });
    expect(a.some((x) => x.startsWith("--remote-debugging"))).toBe(false);
    expect(a.some((x) => x.includes("CalculateNativeWinOcclusion") || x.startsWith("--disable-backgrounding"))).toBe(false);
    expect(a).toContain("--proxy-server=http://127.0.0.1:51234");
    expect(a).toContain("--force-webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(a).toContain("--lang=en-US");
    expect(a).toContain(`--user-data-dir=${dir}`);
    expect(a.at(-1)).toBe("https://accounts.google.com/");
    for (const f of FORBIDDEN_SWITCHES) expect(a.some((x) => x === f || x.startsWith(`${f}=`))).toBe(false);
  });

  it("names the window after the profile, without characters that could break the command line", () => {
    const a = buildChromeArgs({ userDataDir: dir, proxyServer: null, startUrl: "https://example.com/", windowName: 'Mây Sớm "01" --x=\n<b>' });
    expect(a).toContain("--window-name=Mây Sớm 01 --x b");
    expect(safeWindowName("   ")).toBeNull();
    expect(safeWindowName("a".repeat(80))?.length).toBe(60);
  });
});
