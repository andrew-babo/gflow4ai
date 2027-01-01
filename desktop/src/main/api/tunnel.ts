/**
 * Remote access tunnel (docs/build-2.3 AC-RMT-02…05, 12, 14): `cloudflared` as a hidden child of the app.
 * Pinned build, SHA-256 checked on download and before every start, no service install and no machine config;
 * the named-tunnel token reaches the child only through its environment. "Online" is reported only after the
 * public address answers `/v1/health` with this run's instance id.
 */
import { spawn as nodeSpawn, execFile, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { publicFetch } from "./publicFetch";
import {
  TUNNEL_DOWNLOAD_TIMEOUT_MS,
  TUNNEL_FAILS_BEFORE_RESTART,
  TUNNEL_HEALTH_EVERY_MS,
  TUNNEL_MSG,
  TUNNEL_ONLINE_TIMEOUT_MS,
  TUNNEL_RESTART_DELAYS_SEC,
  TUNNEL_STABLE_MS,
  TUNNEL_STOP_TIMEOUT_MS,
  type RemoteState,
} from "../../../../src/studio/domain/remote";

export const CLOUDFLARED_VERSION = "2026.10.7";

export interface TunnelBinary {
  url: string;
  sha256: string;
  bytes: number;
  file: string;
  /** Darwin assets are release tarballs. Their installed executable has its own pinned digest. */
  executable?: { file: string; sha256: string; bytes: number };
}

/** Pinned official GitHub release assets. Darwin archive digests come from GitHub asset metadata and the installed-file digests from the release checksum list. */
export const CLOUDFLARED_BINARIES: Record<string, TunnelBinary> = {
  "win32-x64": {
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-windows-amd64.exe`,
    sha256: "2493dbc168923bb3e59e5e7716f71deced92992eea9acd6e9d74f84ac7751343",
    bytes: 55_390_512,
    file: `cloudflared-${CLOUDFLARED_VERSION}.exe`,
  },
  "darwin-x64": {
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-amd64.tgz`,
    sha256: "02f3edfd87684dd5b705607688e4eb4b323f6e777b81e7b3a85af556aa356848",
    bytes: 21_834_416,
    file: `cloudflared-${CLOUDFLARED_VERSION}-darwin-x64.tgz`,
    executable: {
      file: `cloudflared-${CLOUDFLARED_VERSION}-darwin-x64`,
      sha256: "5c55e77da7012cebca19170357e196176c48c9647cc2ead404702fa125ddbd86",
      bytes: 42_430_512,
    },
  },
  "darwin-arm64": {
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-darwin-arm64.tgz`,
    sha256: "3586ccf397e98e5f437e60e7c307ca6ac463e110580503af8bb8e6f9ebf831bd",
    bytes: 19_847_161,
    file: `cloudflared-${CLOUDFLARED_VERSION}-darwin-arm64.tgz`,
    executable: {
      file: `cloudflared-${CLOUDFLARED_VERSION}-darwin-arm64`,
      sha256: "2136431d5eb467bf447d2ee514b713e192719b143aec1d9e09bf7dc290d5bb12",
      bytes: 39_487_168,
    },
  },
  // Linux build used by the tunnel tests and development.
  "linux-x64": {
    url: `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
    sha256: "1f99fb518b83dec2ba8d870a7cc991d82a77e6196295a3d2754ba17ab9f91872",
    bytes: 40_274_445,
    file: `cloudflared-${CLOUDFLARED_VERSION}`,
  },
};

export const tunnelBinaryFor = (platform: string, arch: string): TunnelBinary | null => CLOUDFLARED_BINARIES[`${platform}-${arch}`] ?? null;

/** Header on the app's own health probes so they stay out of the call log (value is random per run). */
export const SELFCHECK_HEADER = "x-gflow-selfcheck";

export interface TunnelRun {
  mode: "quick" | "named";
  /** Ingress listener the tunnel forwards to. */
  originPort: number;
  /** Named: the public hostname the user configured in Cloudflare. */
  hostname?: string | undefined;
  /** Named: connector token — environment only (AC-RMT-03). */
  token?: string | undefined;
}

export interface TunnelStatus {
  state: Exclude<RemoteState, "waiting_api">;
  progress: number | null;
  url: string | null;
  error: string | null;
  attempt: number;
  since: number | null;
}

type Log = (level: "info" | "warn" | "error", msg: string, data?: Record<string, unknown>) => void;

export interface TunnelDeps {
  binDir: string;
  binary: TunnelBinary | null;
  /** Random per app run; the public health check must echo it. */
  instanceId: string;
  selfCheckToken: string;
  log: Log;
  onChange(s: TunnelStatus): void;
  fetch?: typeof fetch;
  /** Public-Internet GET for health probes (default: resolver that ignores the machine's DNS cache). */
  probeFetch?: (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;
  spawn?: typeof nodeSpawn;
  now?: () => number;
  /** Executable of a running process, or null when it is not running. */
  processPath?: (pid: number) => Promise<string | null>;
  kill?: (pid: number) => void;
  // test overrides
  delaysSec?: readonly number[];
  onlineTimeoutMs?: number;
  probeEveryMs?: number;
  healthEveryMs?: number;
  failsBeforeRestart?: number;
  stableMs?: number;
  /** How long to wait for cloudflared's own readiness before probing anyway. */
  readyGraceMs?: number;
}

/** Environment for the child: an allowlist (no inherited TUNNEL_* or proxy settings), plus the token when named. */
export function childEnv(token?: string, parent: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keep = ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR", "PATH", "Path", "TEMP", "TMP", "USERPROFILE", "HOME", "LOCALAPPDATA", "APPDATA", "ProgramData", "PROGRAMDATA", "COMPUTERNAME", "HOSTNAME", "LANG"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (parent[k] !== undefined) env[k] = parent[k];
  if (token) env.TUNNEL_TOKEN = token;
  return env;
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const s = fs.createReadStream(file);
    s.on("data", (c) => h.update(c));
    s.on("end", () => resolve());
    s.on("error", reject);
  });
  return h.digest("hex");
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen({ host: "127.0.0.1", port: 0 }, () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

const samePath = (a: string, b: string) => (process.platform === "win32" ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));

/** lsof also lists mapped libraries as txt. Match the command (macOS truncates at 31 bytes) and reject ambiguity. */
export function parseDarwinProcessPath(output: string): string | null {
  const lines = output.split(/\r?\n/);
  const command = lines.find((line) => line.startsWith("c"))?.slice(1);
  if (!command) return null;
  const paths = lines.filter((line) => line.startsWith("n/")).map((line) => line.slice(1)).filter((file) => {
    const name = path.posix.basename(file);
    return name === command || (Buffer.byteLength(command) === 31 && name.startsWith(command));
  });
  return paths.length === 1 ? paths[0]! : null;
}

export function defaultProcessPath(pid: number): Promise<string | null> {
  if (process.platform === "linux") return fs.promises.readlink(`/proc/${pid}/exe`).catch(() => null);
  if (process.platform === "darwin") {
    return new Promise((resolve) => {
      execFile("/usr/sbin/lsof", ["-a", "-p", String(Math.floor(pid)), "-d", "txt", "+c", "0", "-Fpcn"], { timeout: 8000 }, (err, stdout) => {
        resolve(err ? null : parseDarwinProcessPath(String(stdout ?? "")));
      });
    });
  }
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${Math.floor(pid)} -ErrorAction SilentlyContinue).Path`],
      { windowsHide: true, timeout: 8000 },
      (err, stdout) => {
        const p = String(stdout ?? "").trim();
        resolve(err || !p ? null : p);
      },
    );
  });
}

/** cloudflared output → the user message it means (AC-RMT-14), or null. */
export function classifyTunnelLine(line: string): string | null {
  if (/failed to (request|unmarshal) quick tunnel|429 Too Many Requests|error code: 1015/i.test(line)) return TUNNEL_MSG.quickRefused;
  if (/Unauthorized|invalid tunnel secret|token is not valid|Provided Tunnel token is not valid|tunnel credentials.*invalid|failed to get tunnel/i.test(line)) return TUNNEL_MSG.badToken;
  if (/failed to dial to edge|dial tcp .*:7844|edge discovery: error|Unable to establish connection with Cloudflare edge|no such host.*argotunnel/i.test(line)) return TUNNEL_MSG.noEdge;
  return null;
}

export class TunnelManager {
  private status: TunnelStatus = { state: "off", progress: null, url: null, error: null, attempt: 0, since: null };
  private child: ChildProcess | null = null;
  private readonly retiring = new WeakSet<ChildProcess>();
  /** Every start/stop bumps this; a launch only continues while its generation is current. */
  private gen = 0;
  private run: TunnelRun | null = null;
  private host: string | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private healthFails = 0;
  private lastLineError: string | null = null;
  private lineBudget = { at: 0, n: 0, key: 0 };
  private switching: Promise<void> = Promise.resolve();

  constructor(private readonly d: TunnelDeps) {}

  private now() {
    return this.d.now ? this.d.now() : Date.now();
  }
  get exePath(): string | null {
    return this.d.binary ? path.join(this.d.binDir, this.d.binary.executable?.file ?? this.d.binary.file) : null;
  }
  private get pidFile() {
    return path.join(this.d.binDir, "tunnel.pid");
  }
  private get configFile() {
    return path.join(this.d.binDir, "cloudflared-gflow.yml");
  }

  view(): TunnelStatus {
    return { ...this.status };
  }

  /** The hostname the ingress listener answers right now (known before verification finishes). */
  hostname(): string | null {
    return this.host;
  }

  childPid(): number | null {
    return this.child?.pid ?? null;
  }

  private set(state: TunnelStatus["state"], patch: Partial<TunnelStatus> = {}) {
    const moved = state !== this.status.state;
    this.status = { ...this.status, ...patch, state, since: moved ? this.now() : this.status.since };
    this.d.onChange(this.view());
  }

  /** Starts, or restarts with new settings; returns at once (progress goes through onChange). Same settings while healthy = no-op. */
  start(run: TunnelRun): Promise<void> {
    const same = this.run && JSON.stringify(this.run) === JSON.stringify(run) && this.status.state !== "error" && this.status.state !== "off";
    if (same) return this.switching;
    const go = async () => {
      await this.halt(false);
      this.run = run;
      this.status = { ...this.status, attempt: 0 };
      const gen = this.gen;
      void this.launch(gen);
    };
    this.switching = this.switching.then(go, go);
    return this.switching;
  }

  /** After an error: the same settings, attempts counted from zero. */
  retry(): Promise<void> {
    const run = this.run;
    if (!run) return this.switching;
    this.run = null;
    return this.start(run);
  }

  /** Stops the child and waits for it (≤ 3 s, then forced) — AC-RMT-12. */
  stop(): Promise<void> {
    const go = () => this.halt(true);
    this.switching = this.switching.then(go, go);
    return this.switching;
  }

  /** Synchronous best effort for app quit. */
  killNow() {
    this.gen++;
    this.clearTimers();
    const c = this.child;
    this.child = null;
    if (c) {
      this.retiring.add(c);
      try {
        c.kill();
      } catch {
        /* gone */
      }
    }
    this.removePidFile();
  }

  private clearTimers() {
    for (const t of [this.retryTimer, this.stableTimer, this.healthTimer]) if (t) clearTimeout(t);
    this.retryTimer = this.stableTimer = this.healthTimer = null;
    this.healthFails = 0;
  }

  private async halt(report: boolean) {
    this.gen++;
    this.clearTimers();
    if (report) this.run = null;
    this.host = null;
    const c = this.child;
    this.child = null;
    if (c) {
      this.retiring.add(c);
      await stopChild(c);
    }
    this.removePidFile();
    if (report && (this.status.state !== "off" || this.status.url || this.status.error)) this.set("off", { url: null, error: null, progress: null, attempt: 0 });
  }

  /** A cloudflared left by a crash is stopped only when both its PID and executable are ours (AC-RMT-12). */
  async cleanupOrphan(): Promise<"none" | "killed" | "kept"> {
    let rec: { pid?: unknown; exe?: unknown } | null = null;
    try {
      rec = JSON.parse(fs.readFileSync(this.pidFile, "utf8"));
    } catch {
      return "none";
    }
    this.removePidFile();
    const pid = rec?.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || typeof rec?.exe !== "string") return "none";
    const actual = await (this.d.processPath ?? defaultProcessPath)(pid);
    const ours = this.exePath;
    if (actual && ours && samePath(actual, rec.exe) && samePath(actual, ours)) {
      try {
        (this.d.kill ?? ((p: number) => process.kill(p)))(pid);
        this.d.log("info", "stopped leftover tunnel process", { pid });
        return "killed";
      } catch {
        return "kept";
      }
    }
    if (actual) this.d.log("info", "leftover tunnel pid belongs to another program — not touched", { pid });
    return actual ? "kept" : "none";
  }

  private removePidFile() {
    try {
      fs.rmSync(this.pidFile, { force: true });
    } catch {
      /* ignore */
    }
  }

  // ───────────── pinned binary ─────────────

  /** The verified executable, downloading it once when absent (AC-RMT-02). Throws with a user message. */
  async ensureBinary(gen: number): Promise<string> {
    const b = this.d.binary;
    const exe = this.exePath;
    if (!b || !exe) throw new Error(TUNNEL_MSG.unsupported);
    const expectedExe = b.executable ?? { file: b.file, sha256: b.sha256, bytes: b.bytes };
    fs.mkdirSync(this.d.binDir, { recursive: true });
    if (fs.existsSync(exe)) {
      const st = b.executable ? fs.lstatSync(exe) : fs.statSync(exe);
      if (b.executable && (!st.isFile() || st.isSymbolicLink())) {
        fs.rmSync(exe, { force: true });
        this.d.log("warn", "cached tunnel executable was not a regular file — deleted", { size: st.size });
        throw new Error(TUNNEL_MSG.hashMismatch);
      }
      const h = st.size === expectedExe.bytes ? await sha256File(exe) : "size";
      if (h === expectedExe.sha256) {
        if (b.executable && (st.mode & 0o111) === 0) fs.chmodSync(exe, 0o755);
        return exe;
      }
      fs.rmSync(exe, { force: true });
      this.d.log("warn", "tunnel binary did not match its pinned hash — deleted", { size: st.size });
      throw new Error(TUNNEL_MSG.hashMismatch);
    }
    this.set("downloading", { progress: 0, error: null, url: null });
    const part = `${exe}.part`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), TUNNEL_DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await (this.d.fetch ?? fetch)(b.url, { signal: ac.signal, redirect: "follow" });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const h = createHash("sha256");
      const out = fs.createWriteStream(part);
      let got = 0;
      let reported = 0;
      const reader = res.body.getReader();
      try {
        for (;;) {
          if (gen !== this.gen) throw new Error("cancelled");
          const { done, value } = await reader.read();
          if (done) break;
          got += value.length;
          if (got > b.bytes) throw new Error("too large");
          h.update(value);
          if (!out.write(value)) await new Promise<void>((r) => out.once("drain", () => r()));
          if (Date.now() - reported > 250) {
            reported = Date.now();
            this.set("downloading", { progress: Math.min(1, got / b.bytes) });
          }
        }
      } finally {
        await new Promise<void>((resolve) => out.end(() => resolve()));
      }
      const digest = h.digest("hex");
      if (digest !== b.sha256 || got !== b.bytes) {
        fs.rmSync(part, { force: true });
        this.d.log("warn", "downloaded tunnel binary did not match its pinned hash", { bytes: got });
        throw new Error(TUNNEL_MSG.hashMismatch);
      }
      if (b.executable) {
        const staging = fs.mkdtempSync(path.join(this.d.binDir, ".cloudflared-"));
        try {
          await new Promise<void>((resolve, reject) => {
            execFile("/usr/bin/tar", ["-xzf", part, "-C", staging, "--no-same-owner", "--", "cloudflared"], { timeout: 30_000, windowsHide: true }, (error) => {
              if (error) reject(error);
              else resolve();
            });
          });
          const extracted = path.join(staging, "cloudflared");
          const st = fs.lstatSync(extracted);
          if (!st.isFile() || st.isSymbolicLink() || st.size !== expectedExe.bytes || (await sha256File(extracted)) !== expectedExe.sha256) {
            throw new Error(TUNNEL_MSG.hashMismatch);
          }
          fs.chmodSync(extracted, 0o755);
          fs.renameSync(extracted, exe);
        } finally {
          fs.rmSync(staging, { recursive: true, force: true });
          fs.rmSync(part, { force: true });
        }
      } else {
        fs.renameSync(part, exe);
        if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
      }
      this.d.log("info", "tunnel binary downloaded and verified", { version: CLOUDFLARED_VERSION, bytes: got });
      return exe;
    } catch (e) {
      fs.rmSync(part, { force: true });
      const msg = (e as Error).message;
      if (msg === TUNNEL_MSG.hashMismatch || msg === "cancelled") throw e;
      this.d.log("warn", "tunnel download failed", { error: msg });
      throw new Error(TUNNEL_MSG.download);
    } finally {
      clearTimeout(timer);
    }
  }

  // ───────────── run loop ─────────────

  private async launch(gen: number): Promise<void> {
    const run = this.run;
    if (!run || gen !== this.gen) return;
    if (run.mode === "named" && (!run.token || !run.hostname)) {
      this.set("error", { error: TUNNEL_MSG.missingNamed, url: null, progress: null });
      return;
    }
    let exe: string;
    try {
      exe = await this.ensureBinary(gen);
    } catch (e) {
      if (gen !== this.gen || (e as Error).message === "cancelled") return;
      this.set("error", { error: (e as Error).message, progress: null, url: null });
      return;
    }
    if (gen !== this.gen) return;
    this.set("starting", { progress: null, error: null, url: null });
    const metricsPort = await freePort().catch(() => 0);
    if (gen !== this.gen) return;
    // Not empty on purpose: an empty file makes cloudflared look for the user's own ~/.cloudflared config.
    fs.writeFileSync(this.configFile, "# GFlow4AI: app-owned, never the user's own cloudflared config\nno-autoupdate: true\n");
    const args = ["tunnel", "--config", this.configFile, "--no-autoupdate", "--metrics", `127.0.0.1:${metricsPort}`, "--loglevel", "info"];
    if (run.mode === "quick") args.push("--url", `http://127.0.0.1:${run.originPort}`);
    else args.push("run");
    this.host = run.mode === "named" ? run.hostname!.toLowerCase() : null;
    this.lastLineError = null;
    let child: ChildProcess;
    try {
      child = (this.d.spawn ?? nodeSpawn)(exe, args, { windowsHide: true, shell: false, env: childEnv(run.mode === "named" ? run.token : undefined), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      this.d.log("error", "tunnel spawn failed", { error: String(e) });
      return this.failed(gen, TUNNEL_MSG.noEdge);
    }
    this.child = child;
    if (child.pid) fs.writeFileSync(this.pidFile, JSON.stringify({ pid: child.pid, exe, startedAt: this.now() }));
    let buf = "";
    const feed = (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        this.onLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
      if (buf.length > 8192) buf = "";
    };
    child.stdout?.on("data", feed);
    child.stderr?.on("data", feed);
    child.on("error", (e) => this.d.log("warn", "tunnel process error", { error: String(e) }));
    child.on("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      if (this.retiring.has(child) || gen !== this.gen) return;
      this.d.log("warn", "tunnel process exited", { code, signal });
      this.removePidFile();
      if (this.healthTimer) clearTimeout(this.healthTimer);
      this.healthTimer = null;
      this.failed(gen, this.lastLineError ?? TUNNEL_MSG.noEdge);
    });

    const deadline = this.now() + (this.d.onlineTimeoutMs ?? TUNNEL_ONLINE_TIMEOUT_MS);
    const every = this.d.probeEveryMs ?? 2000;
    // Probing a quick-tunnel name before Cloudflare has registered the connection only invites a cached
    // "not found"; wait for cloudflared's own readiness first (bounded, then probe anyway).
    let hostAt = 0;
    let edgeReady = !metricsPort;
    while (gen === this.gen && this.child === child && this.now() < deadline) {
      if (!this.host && metricsPort) this.host = await this.quickHostname(metricsPort);
      if (gen !== this.gen) return;
      if (this.host) {
        if (!hostAt) hostAt = this.now();
        if (this.status.state !== "verifying") this.set("verifying", { url: `https://${this.host}` });
        if (!edgeReady) {
          edgeReady = (await this.edgeReady(metricsPort)) || this.now() - hostAt >= (this.d.readyGraceMs ?? 30_000);
          if (edgeReady) this.d.log("info", "tunnel connected to Cloudflare", { afterMs: this.now() - hostAt });
        }
        if (gen !== this.gen) return;
        if (edgeReady && (await this.probe(this.host))) {
          if (gen !== this.gen || this.child !== child) return;
          this.set("online", { url: `https://${this.host}`, error: null });
          this.d.log("info", "tunnel online", { mode: run.mode });
          this.stableTimer = setTimeout(() => {
            if (gen === this.gen) this.status = { ...this.status, attempt: 0 };
          }, this.d.stableMs ?? TUNNEL_STABLE_MS);
          this.stableTimer.unref?.();
          this.watch(gen, child);
          return;
        }
      }
      await new Promise((r) => setTimeout(r, every));
    }
    if (gen !== this.gen || this.child !== child) return;
    this.d.log("warn", "tunnel did not verify in time", { mode: run.mode, hostname: !!this.host });
    const reason = this.lastLineError ?? (this.host ? TUNNEL_MSG.verify : TUNNEL_MSG.noEdge);
    this.child = null;
    this.retiring.add(child);
    void stopChild(child);
    this.removePidFile();
    this.failed(gen, reason);
  }

  /** AC-RMT-05 — public health while online; 3 misses in a row restart the child (one back-off step). */
  private watch(gen: number, child: ChildProcess) {
    const tick = () => {
      this.healthTimer = setTimeout(async () => {
        this.healthTimer = null;
        if (gen !== this.gen || this.child !== child || !this.host) return;
        const ok = await this.probe(this.host);
        if (gen !== this.gen || this.child !== child) return;
        if (ok) {
          this.healthFails = 0;
          return tick();
        }
        this.healthFails++;
        this.d.log("warn", "tunnel health check failed", { fails: this.healthFails });
        if (this.healthFails < (this.d.failsBeforeRestart ?? TUNNEL_FAILS_BEFORE_RESTART)) return tick();
        this.healthFails = 0;
        this.child = null;
        this.retiring.add(child);
        void stopChild(child);
        this.removePidFile();
        this.failed(gen, TUNNEL_MSG.lost);
      }, this.d.healthEveryMs ?? TUNNEL_HEALTH_EVERY_MS);
      this.healthTimer.unref?.();
    };
    tick();
  }

  private failed(gen: number, reason: string) {
    if (gen !== this.gen) return;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
    const attempt = this.status.attempt + 1;
    const delays = this.d.delaysSec ?? TUNNEL_RESTART_DELAYS_SEC;
    if (attempt > delays.length) {
      this.host = null;
      this.set("error", { error: `${TUNNEL_MSG.gaveUp} (${reason})`, url: null, attempt, progress: null });
      return;
    }
    this.host = this.run?.mode === "named" ? (this.run.hostname ?? null) : null;
    this.set("retrying", { error: reason, url: null, attempt, progress: null });
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (gen === this.gen) void this.launch(gen);
    }, delays[attempt - 1]! * 1000);
    this.retryTimer.unref?.();
  }

  /** cloudflared's local readiness: at least one registered connection to Cloudflare. */
  private async edgeReady(metricsPort: number): Promise<boolean> {
    try {
      const r = await (this.d.fetch ?? fetch)(`http://127.0.0.1:${metricsPort}/ready`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return false;
      const j = (await r.json().catch(() => ({}))) as { readyConnections?: unknown };
      return typeof j.readyConnections !== "number" || j.readyConnections > 0;
    } catch {
      return false;
    }
  }

  private async quickHostname(metricsPort: number): Promise<string | null> {
    try {
      const r = await (this.d.fetch ?? fetch)(`http://127.0.0.1:${metricsPort}/quicktunnel`, { signal: AbortSignal.timeout(2000) });
      if (!r.ok) return null;
      const j = (await r.json()) as { hostname?: unknown };
      const h = typeof j.hostname === "string" ? j.hostname.trim().toLowerCase() : "";
      return /^[a-z0-9-]+\.trycloudflare\.com$/.test(h) ? h : null;
    } catch {
      return null;
    }
  }

  /** The public address answers with this run's instance id (so a stale DNS record or another app never counts). */
  private async probe(host: string): Promise<boolean> {
    try {
      const get = this.d.probeFetch ?? (this.d.fetch ? (u: string, i: { headers: Record<string, string>; signal: AbortSignal }) => this.d.fetch!(u, i) : publicFetch);
      const r = await get(`https://${host}/v1/health`, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "GFlow4AI-selfcheck", [SELFCHECK_HEADER]: this.d.selfCheckToken } });
      if (!r.ok) return false;
      const j = (await r.json()) as { instance?: unknown };
      return j.instance === this.d.instanceId;
    } catch {
      return false;
    }
  }

  private onLine(raw: string) {
    const line = raw.trim();
    if (!line) return;
    const why = classifyTunnelLine(line);
    if (why) this.lastLineError = why;
    if (!this.host && this.run?.mode === "quick") {
      const m = /https:\/\/([a-z0-9-]+\.trycloudflare\.com)/i.exec(line);
      if (m) this.host = m[1]!.toLowerCase();
    }
    // Bounded, never the token (it is not in argv or output). Connection events, warnings and errors get their own
    // budget so the start-up banner cannot crowd out the lines that explain a failure.
    const now = Date.now();
    if (now - this.lineBudget.at > 60_000) this.lineBudget = { at: now, n: 0, key: 0 };
    const key = /\b(ERR|WRN)\b|error|fail|Registered tunnel connection|Unregistered|Retrying|trycloudflare\.com/i.test(line);
    const banner = /\bINF\s+(\+-+\+|\|\s{2,})|ICMP proxy|curve preferences/.test(line);
    const allowed = key ? this.lineBudget.key++ < 40 : !banner && this.lineBudget.n++ < 15;
    if (allowed) this.d.log(/\bERR\b|error/i.test(line) ? "warn" : "info", "cloudflared", { line: line.slice(0, 300) });
  }
}

function stopChild(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      try {
        c.kill("SIGKILL");
      } catch {
        /* gone */
      }
      resolve();
    }, TUNNEL_STOP_TIMEOUT_MS);
    c.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      c.kill();
    } catch {
      clearTimeout(t);
      resolve();
    }
  });
}
