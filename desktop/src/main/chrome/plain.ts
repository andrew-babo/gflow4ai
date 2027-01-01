/**
 * A plain Chrome for one profile: spawned like a person's own Chrome shortcut — no debugging pipe or port,
 * no CDP, no injected scripts — so nothing on the page or in the browser can tell an app is attached while
 * the user signs in to Google (the Youtube Content Clearer way). Flow Studio only keeps:
 * - the process handle, to notice when the window is closed and to close it gracefully (cookies flushed);
 * - the profile's loopback forwarder (owned by the service), so traffic still cannot leave the proxy.
 * Live frames, tabs and the time-zone override need the control connection and are not available here.
 */
import { EventEmitter } from "node:events";
import type { ChildProcess, ExecFileOptions, SpawnOptions } from "node:child_process";
import type { ChromeExit } from "./session";
import { macWindow } from "./macWindow";

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
export type ExecFn = (file: string, args: string[], options: ExecFileOptions, cb: (error: Error | null, stdout: string, stderr: string) => void) => unknown;

export interface PlainChromeOptions {
  chromePath: string;
  args: string[];
  spawn: SpawnFn;
  exec: ExecFn;
  env?: Record<string, string> | undefined;
  platform?: NodeJS.Platform | undefined;
  /** A Chrome that is still alive after this long counts as started. */
  settleMs?: number | undefined;
}

export class PlainChromeError extends Error {
  constructor(
    message: string,
    readonly code: "spawn" | "handoff" | "early_exit",
  ) {
    super(message);
    this.name = "PlainChromeError";
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** PowerShell that restores and raises the profile's Chrome window (minimise→restore reliably wins foreground). */
export function focusScript(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("invalid pid");
  return [
    `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
    "$h = $p.MainWindowHandle",
    "if ($h -eq [IntPtr]::Zero) { exit 3 }",
    `Add-Type -Namespace FlowStudio -Name Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n); [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);'`,
    "if (-not [FlowStudio.Win]::IsIconic($h)) { [void][FlowStudio.Win]::ShowWindowAsync($h, 6); Start-Sleep -Milliseconds 150 }",
    "[void][FlowStudio.Win]::ShowWindowAsync($h, 9)",
    "Start-Sleep -Milliseconds 80",
    "[void][FlowStudio.Win]::SetForegroundWindow($h)",
  ].join("; ");
}

export const encodePowerShell = (script: string) => Buffer.from(script, "utf16le").toString("base64");

export class PlainChrome extends EventEmitter {
  private proc: ChildProcess | null = null;
  private exited: ChromeExit | null = null;
  private stopRequested = false;
  private stderrTail = "";
  private readonly waiters: ((e: ChromeExit) => void)[] = [];
  private readonly platform: NodeJS.Platform;

  constructor(private readonly opts: PlainChromeOptions) {
    super();
    this.platform = opts.platform ?? process.platform;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get hasExited(): boolean {
    return this.exited !== null;
  }

  get diagnostics(): string {
    return this.stderrTail;
  }

  private waitForExit(timeoutMs: number): Promise<ChromeExit | null> {
    if (this.exited) return Promise.resolve(this.exited);
    return new Promise((resolve) => {
      const done = (exit: ChromeExit) => {
        clearTimeout(timer);
        resolve(exit);
      };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(done);
        if (i >= 0) this.waiters.splice(i, 1);
        resolve(null);
      }, Math.max(0, timeoutMs));
      this.waiters.push(done);
    });
  }

  async start(): Promise<void> {
    const proc = this.opts.spawn(this.opts.chromePath, this.opts.args, {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: false,
      detached: false,
      ...(this.opts.env ? { env: { ...process.env, ...this.opts.env } } : {}),
    });
    this.proc = proc;
    proc.stderr?.on("data", (c: Buffer) => {
      this.stderrTail = (this.stderrTail + c.toString("utf8")).slice(-4000);
    });
    const exit = new Promise<ChromeExit>((resolve) => {
      proc.once("exit", (code, signal) => {
        this.exited = { code, signal, requested: this.stopRequested };
        resolve(this.exited);
        for (const w of this.waiters.splice(0)) w(this.exited);
        this.emit("exit", this.exited);
      });
    });
    const failed = new Promise<never>((_, reject) => {
      proc.once("error", (e) => reject(new PlainChromeError(`Không chạy được Chrome: ${e.message}`, "spawn")));
    });
    const settled = wait(this.opts.settleMs ?? 2500);
    await Promise.race([
      settled,
      failed,
      exit.then((e) => {
        // Chrome hands a second launch for the same profile to the Chrome already running it, then exits 0.
        if (e.code === 0) throw new PlainChromeError("Hồ sơ này đang có một Chrome khác chạy (cửa sổ cũ chưa đóng) — đóng cửa sổ đó rồi mở lại", "handoff");
        throw new PlainChromeError(`Chrome thoát ngay khi mở (mã ${e.code ?? e.signal ?? "?"})`, "early_exit");
      }),
    ]).catch((e) => {
      if (!this.exited) proc.kill();
      throw e;
    });
  }

  /**
   * Graceful close (Windows: WM_CLOSE via taskkill without /F, the same as clicking the window's X; POSIX
   * SIGINT — measured: SIGTERM often exits before the cookie store is written, SIGINT did not), so Chrome writes
   * its cookies. A forced signal follows the grace period and shutdown itself always has a bounded wait.
   */
  async stop(graceMs = 8000): Promise<ChromeExit> {
    if (this.exited) return this.exited;
    const proc = this.proc;
    const pid = proc?.pid;
    if (!proc || !pid) throw new Error("Chrome chưa chạy");
    this.stopRequested = true;
    if (this.platform === "win32") {
      const gone = new Promise<ChromeExit>((resolve) => this.waiters.push(resolve));
      void this.run("taskkill.exe", ["/PID", String(pid)]);
      const force = setTimeout(() => {
        if (!this.exited) void this.run("taskkill.exe", ["/PID", String(pid), "/T", "/F"]);
      }, graceMs);
      const exit = await gone;
      clearTimeout(force);
      return exit;
    }
    try { proc.kill("SIGINT"); } catch { /* already gone */ }
    const graceful = await this.waitForExit(graceMs);
    if (graceful) return graceful;
    try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    const forced = await this.waitForExit(2000);
    if (forced) return forced;
    throw new Error("Chrome did not exit after forced termination");
  }

  /** Raises the window. Resolves false where the OS offers no way to do it from here. */
  async focus(): Promise<boolean> {
    const pid = this.pid;
    if (!pid || this.exited) throw new Error("Chrome đã đóng");
    if (this.platform === "darwin") return macWindow(pid, "activate");
    if (this.platform !== "win32") return false;
    const code = await this.run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShell(focusScript(pid))], 15_000);
    return code === 0;
  }

  private run(file: string, args: string[], timeout = 15_000): Promise<number> {
    return new Promise((resolve) => {
      this.opts.exec(file, args, { windowsHide: true, timeout }, (err) => {
        const c = (err as (Error & { code?: unknown }) | null)?.code;
        resolve(err ? (typeof c === "number" ? c : 1) : 0);
      });
    });
  }
}
