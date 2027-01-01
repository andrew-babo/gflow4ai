import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chromeTime, readCookieNames } from "../src/main/chrome/cookies";
import { focusScript, PlainChrome, PlainChromeError, type ExecFn } from "../src/main/chrome/plain";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const exec: ExecFn = (f, a, o, cb) => execFile(f, a, { ...o, encoding: "utf8" }, (e, out, err) => cb(e, String(out), String(err)));
const node = (code: string, settleMs = 300) => new PlainChrome({ chromePath: process.execPath, args: ["-e", code], spawn, exec, settleMs, platform: "linux" });

describe("PlainChrome process lifecycle", () => {
  it("counts a process that stays up as started, and closes it gracefully", async () => {
    const c = node("setInterval(() => {}, 1000)");
    await c.start();
    expect(c.pid).toBeGreaterThan(0);
    expect(c.hasExited).toBe(false);
    const e = await c.stop(2000);
    expect(e.requested).toBe(true);
    expect(c.hasExited).toBe(true);
  });

  it.skipIf(process.platform === "win32")("forces a POSIX child closed after the graceful signal timeout", async () => {
    const c = node('process.on("SIGINT", () => {}); process.stderr.write("ready"); setInterval(() => {}, 1000)');
    await c.start();
    try {
      // On a busy host the child can still be starting when the initial settle period ends.
      await vi.waitFor(() => expect(c.diagnostics).toContain("ready"), { timeout: 10_000 });
      expect(await c.stop(25)).toMatchObject({ requested: true, signal: "SIGKILL" });
    } finally {
      if (!c.hasExited) await c.stop(25);
    }
  });

  it("reports a hand-off to an already running Chrome (exit 0 right away) as such", async () => {
    await expect(node("process.exit(0)", 3000).start()).rejects.toMatchObject({ code: "handoff" });
  });

  it("reports any other early exit as a failed start", async () => {
    const err = await node("process.exit(3)", 3000).start().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PlainChromeError);
    expect((err as PlainChromeError).code).toBe("early_exit");
  });

  it("reports a missing Chrome binary as a spawn failure", async () => {
    const c = new PlainChrome({ chromePath: "/nonexistent/chrome", args: [], spawn, exec, settleMs: 3000, platform: "linux" });
    await expect(c.start()).rejects.toMatchObject({ code: "spawn" });
  });

  it("emits exit when the user closes the window", async () => {
    const c = node("setTimeout(() => process.exit(0), 400)");
    await c.start();
    const e = await new Promise<{ code: number | null; requested: boolean }>((r) => c.once("exit", r));
    expect(e).toMatchObject({ code: 0, requested: false });
  });

  it("only builds a focus script for a real pid", () => {
    expect(() => focusScript(0)).toThrow();
    expect(() => focusScript(Number.NaN)).toThrow();
    expect(focusScript(1234)).toContain("Get-Process -Id 1234");
  });
});

describe("readCookieNames (session from a stopped profile)", () => {
  function profileWithCookies(rows: { host: string; name: string; expires: bigint }[]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-cookies-"));
    dirs.push(dir);
    const file = path.join(dir, "Default", "Network", "Cookies");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, expires_utc INTEGER)");
    const ins = db.prepare("INSERT INTO cookies VALUES (?, ?, '', ?, ?)");
    for (const r of rows) ins.run(r.host, r.name, Buffer.from("v10-encrypted-secret"), r.expires);
    db.close();
    return dir;
  }

  it("returns names and hosts of unexpired cookies only — never values", () => {
    const now = Date.UTC(2026, 10, 2);
    const dir = profileWithCookies([
      { host: ".google.com", name: "SID", expires: chromeTime(now + 86_400_000) },
      { host: ".google.com", name: "__Secure-1PSID", expires: 0n },
      { host: ".google.com", name: "OLD", expires: chromeTime(now - 1000) },
    ]);
    const rows = readCookieNames(dir, now);
    expect(rows).toEqual([
      { domain: ".google.com", name: "SID" },
      { domain: ".google.com", name: "__Secure-1PSID" },
    ]);
    expect(JSON.stringify(rows)).not.toContain("secret");
  });

  it("returns null for a profile that has no cookie store yet", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fs-cookies-"));
    dirs.push(dir);
    expect(readCookieNames(dir)).toBeNull();
  });

  it("converts to Chrome's 1601-based microsecond clock", () => {
    expect(chromeTime(0)).toBe(11_644_473_600_000_000n);
  });
});
