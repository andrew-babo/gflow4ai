import { describe, expect, it } from "vitest";
import { MOD, TabControl, type TabChannel } from "../src/main/chrome/tab";
import { behaviorFor, DEFAULT_BEHAVIOR } from "../../src/studio/domain/behavior";

/** A tab channel whose Page.navigate reply is controlled by the test. */
function channel(navigate: () => Promise<{ errorText?: string }>): TabChannel {
  return {
    targetId: "T1",
    closed: false,
    send: <T>(method: string) => (method === "Page.navigate" ? navigate() : Promise.resolve({})) as Promise<T>,
    sendBrowser: <T>() => Promise.resolve({} as T),
    onEvent: () => () => {},
  };
}

/** A channel that records every CDP call for assertion. */
function recordingChannel(platform?: NodeJS.Platform): TabChannel & { calls: { method: string; params: Record<string, unknown> }[] } {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  return {
    targetId: "T1",
    platform,
    closed: false,
    calls,
    send: <T>(method: string, params?: Record<string, unknown>) => {
      calls.push({ method, params: params ?? {} });
      return Promise.resolve({} as T);
    },
    sendBrowser: <T>() => Promise.resolve({} as T),
    onEvent: () => () => {},
  };
}

describe("TabControl.navigate (build 2.0 AC-JOB-03: a slow proxy must not fail the job on a late reply)", () => {
  it("returns after the reply window when Chrome has not answered yet, so the caller watches the page", async () => {
    const tab = new TabControl(channel(() => new Promise(() => {})));
    const t0 = Date.now();
    await expect(tab.navigate("https://flow.google.com/", 30)).resolves.toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it("still fails when Chrome rejects the navigation (proxy down)", async () => {
    const tab = new TabControl(channel(async () => ({ errorText: "net::ERR_PROXY_CONNECTION_FAILED" })));
    await expect(tab.navigate("https://flow.google.com/", 1000)).rejects.toThrow(/ERR_PROXY_CONNECTION_FAILED/);
  });

  it("ignores a reply that fails after the window closed (no unhandled rejection)", async () => {
    const tab = new TabControl(channel(() => new Promise((_, reject) => setTimeout(() => reject(new Error("late")), 60))));
    await expect(tab.navigate("https://flow.google.com/", 10)).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 100));
  });
});

describe("TabControl.typeText", () => {
  const noSleep = () => Promise.resolve();

  it("types each character individually via Input.insertText", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep });
    await tab.typeText("hello");
    const inserts = ch.calls.filter((c) => c.method === "Input.insertText");
    expect(inserts).toHaveLength(5);
    expect(inserts.map((c) => c.params.text)).toEqual(["h", "e", "l", "l", "o"]);
  });

  it("sends whitespace as a single chunk", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep });
    await tab.typeText("a b");
    const inserts = ch.calls.filter((c) => c.method === "Input.insertText");
    expect(inserts).toHaveLength(3); // "a", " ", "b"
    expect(inserts[1]!.params.text).toBe(" ");
  });

  it("falls back to insertText for very long text", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep });
    const long = "x".repeat(2001);
    await tab.typeText(long);
    const inserts = ch.calls.filter((c) => c.method === "Input.insertText");
    // insertText chunks at 120 chars: ceil(2001/120) = 17 chunks
    expect(inserts.length).toBeLessThan(20);
    expect(inserts.length).toBeGreaterThan(10);
  });

  it("respects abort signal", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep });
    const ac = new AbortController();
    ac.abort();
    await expect(tab.typeText("hello", ac.signal)).rejects.toThrow("Đã huỷ");
  });

  it("uses behavior profile for typing speed", async () => {
    const ch = recordingChannel();
    const sleeps: number[] = [];
    const tab = new TabControl(ch, {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0.5, // deterministic
    });
    const behavior = behaviorFor("test-profile");
    tab.setBehavior(behavior);
    await tab.typeText("ab");
    // Each character delay should be 1000/cps where cps is in behavior range
    const charSleeps = sleeps.filter((s) => s > 50); // filter out tiny inter-word pauses
    expect(charSleeps.length).toBeGreaterThanOrEqual(2);
    for (const s of charSleeps) {
      const cps = 1000 / s;
      expect(cps).toBeGreaterThanOrEqual(behavior.typingCps[0] - 1);
      expect(cps).toBeLessThanOrEqual(behavior.typingCps[1] + 1);
    }
  });
});

describe("TabControl.key", () => {
  it("maps the driver's select-all shortcut to Command+A on macOS", async () => {
    const ch = recordingChannel("darwin");
    const tab = new TabControl(ch, { sleep: () => Promise.resolve() });
    await tab.key("a", MOD.ctrl);
    const down = ch.calls.find((call) => call.method === "Input.dispatchKeyEvent")!;
    expect(down.params.modifiers).toBe(MOD.meta);
    expect(down.params.commands).toEqual(["selectAll"]);
    expect(down.params.nativeVirtualKeyCode).toBeUndefined();
  });

  it("keeps the driver's select-all shortcut as Ctrl+A on Windows", async () => {
    const ch = recordingChannel("win32");
    const tab = new TabControl(ch, { sleep: () => Promise.resolve() });
    await tab.key("a", MOD.ctrl);
    const down = ch.calls.find((call) => call.method === "Input.dispatchKeyEvent")!;
    expect(down.params.modifiers).toBe(MOD.ctrl);
    expect(down.params.commands).toBeUndefined();
  });
});

describe("TabControl.moveMouse", () => {
  const noSleep = () => Promise.resolve();

  it("sends multiple mouseMoved events along a curve", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep, random: () => 0.5 });
    await tab.moveMouse(500, 300);
    const moves = ch.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseMoved");
    // Should have multiple intermediate points, not just one teleport
    expect(moves.length).toBeGreaterThan(3);
    // Last point should be the target
    const last = moves[moves.length - 1]!;
    expect(last.params.x).toBe(500);
    expect(last.params.y).toBe(300);
  });

  it("skips movement when already at target", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep });
    await tab.moveMouse(100, 100);
    ch.calls.length = 0;
    await tab.moveMouse(101, 101); // < 3px away
    const moves = ch.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(moves).toHaveLength(0);
  });

  it("click uses moveMouse before pressing", async () => {
    const ch = recordingChannel();
    const tab = new TabControl(ch, { sleep: noSleep, random: () => 0.5 });
    await tab.click(200, 150);
    const events = ch.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    const types = events.map((e) => e.params.type);
    // Should have mouseMoved events before mousePressed
    const pressIdx = types.indexOf("mousePressed");
    expect(pressIdx).toBeGreaterThan(0);
    expect(types[pressIdx - 1]).toBe("mouseMoved");
    expect(types[types.length - 1]).toBe("mouseReleased");
  });
});
