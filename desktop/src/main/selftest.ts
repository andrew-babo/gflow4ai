/**
 * `--self-test=<dir>` — end-to-end check without touching user data.
 * `--self-test-local=<dir>` only checks the local desktop, Chrome and loopback API.
 * runs in a throw-away data dir, uses a local authenticated upstream proxy, launches real Chrome,
 * and writes report.json + screenshots to <dir>. Exit code 0 = every step passed.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { probeVideoDuration } from "./media/probe";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { Server } from "proxy-chain";
import type { Snapshot } from "../../../src/studio/api";
import { StudioError } from "../../../src/studio/api";
import { chromeUiLocale } from "../../../src/studio/domain/network";
import { EDIT_PRICE_UPLOAD } from "../../../src/studio/domain/flow";
import { MCP_TOOLS } from "../../../src/studio/domain/agentGuide";
import { API_PORT_DEFAULT } from "../../../src/studio/domain/apiRules";
import { readMacProcessCommandLine } from "./chrome/process";
import { macWindow } from "./chrome/macWindow";
import type { LogFn, StudioService } from "./service";
import { hiddenTaskbarWindows } from "./chrome/taskbar";
import { openTunnel } from "./proxy/check";
import { sha256File, tunnelBinaryFor } from "./api/tunnel";
import { publicFetch } from "./api/publicFetch";
import { readH2 } from "./flow/flowread";
import type { Store } from "./store";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

interface Step {
  name: string;
  ok: boolean;
  ms: number;
  detail?: unknown;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Falsy = null | undefined | false;
async function waitFor<T>(
  fn: () => T | Falsy | Promise<T | Falsy>,
  timeoutMs: number,
  every = 200,
): Promise<T | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(every);
  }
  return null;
}

function commandLine(pid: number): Promise<string> {
  if (process.platform === "darwin") return readMacProcessCommandLine(pid);
  return new Promise((resolve) => {
    if (process.platform !== "win32") {
      fs.readFile(`/proc/${pid}/cmdline`, "utf8", (e, s) =>
        resolve(e ? "" : s.replace(/\0/g, " ")),
      );
      return;
    }
    execFile(
      "wmic",
      ["process", "where", `processid=${pid}`, "get", "commandline", "/format:list"],
      { windowsHide: true },
      (e, out) => resolve(e ? "" : out),
    );
  });
}

function closeGracefully(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform === "win32")
      execFile("taskkill", ["/PID", String(pid)], { windowsHide: true }, () => resolve());
    else {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
      resolve();
    }
  });
}

/** One raw loopback HTTP call (explicit Host/Origin, which fetch cannot set). */
function rawCall(port: number, method: string, p: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      { host: "127.0.0.1", port, method, path: p, agent: false, headers: { host: `127.0.0.1:${port}`, ...(data ? { "content-type": "application/json", "content-length": String(data.length) } : {}), ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error("no answer in 10 s")));
    req.on("error", reject);
    req.end(data);
  });
}

/** A free loopback port, released before returning. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

/** Inspect actual listening sockets independently of the application's bind configuration. */
function listeners(port: number): Promise<string[]> {
  return new Promise((resolve) => {
    if (process.platform === "darwin") {
      execFile("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fn"], { timeout: 5000 }, (e, out) => {
        resolve(e ? [] : out.split("\n").filter((s) => s.startsWith("n")).map((s) => s.slice(1)));
      });
      return;
    }
    if (process.platform !== "win32") return resolve([]);
    execFile("netstat", ["-ano", "-p", "TCP"], { windowsHide: true }, (e, out) => {
      if (e) return resolve([]);
      resolve(
        out
          .split(/\r?\n/)
          .map((l) => l.trim().split(/\s+/))
          .filter((c) => c[0] === "TCP" && c[3] === "LISTENING" && c[1]?.endsWith(`:${port}`))
          .map((c) => c[1]!),
      );
    });
  });
}

export async function runSelfTest(o: {
  service: StudioService;
  window: BrowserWindow;
  reportDir: string;
  dataDir: string;
  log: LogFn;
  realProxyFile?: string | undefined;
  /** Folder of real Flow videos for the logo-removal steps (`--self-test-logo=<dir>`). */
  logoDir?: string | undefined;
  /** Only the logo-removal steps (`--self-test-logo-only`), for quick engine checks. */
  logoOnly?: boolean | undefined;
  localOnly?: boolean;
}): Promise<number> {
  const { service: svc, window: win, reportDir, dataDir, log } = o;
  fs.mkdirSync(reportDir, { recursive: true });
  const steps: Step[] = [];
  const t0 = Date.now();
  const snap = () => svc.snapshot();
  const prof = (id: string) => snap().profiles.find((p) => p.id === id);
  const parked = async (id: string, offScreen: boolean) => process.platform === "darwin"
    ? macWindow(svc.debugPid(id) ?? 0, "hidden")
    : offScreen;
  // AppKit hides the profile, so Chrome may pause animation callbacks. Check the actual wall pixels.
  async function checkParkedPicture(id: string) {
    const frame = svc.getFrame(id);
    assert(frame, "no parked picture");
    await svc.debugEvaluate(id, "document.body.style.backgroundColor = 'rgb(38, 112, 173)'");
    assert(await waitFor(() => {
      const next = svc.getFrame(id);
      return next && next.at > frame.at && next.src !== frame.src;
    }, 15_000), "parked Chrome picture did not change");
  }
  /** Runs code in the app window, failing the step instead of hanging the whole self-test. */
  const inWindow = <T,>(code: string, ms = 60_000): Promise<T> =>
    Promise.race([
      win.webContents.executeJavaScript(code) as Promise<T>,
      new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`app window did not answer in ${ms / 1000} s`)), ms)),
    ]);

  async function step(name: string, fn: () => Promise<unknown>): Promise<boolean> {
    const s = Date.now();
    try {
      const detail = await fn();
      steps.push({ name, ok: true, ms: Date.now() - s, detail });
      log("info", `self-test ✓ ${name}`, { ms: Date.now() - s });
      return true;
    } catch (e) {
      const detail =
        e instanceof StudioError
          ? { code: e.code, message: e.message }
          : e instanceof Error
            ? e.message
            : String(e);
      steps.push({ name, ok: false, ms: Date.now() - s, detail });
      log("warn", `self-test ✗ ${name}`, { detail });
      return false;
    }
  }

  if (o.localOnly) {
    const port = API_PORT_DEFAULT;
    const url = `http://127.0.0.1:${port}/v1/health`;
    const online = await step("local REST and MCP", async () => {
      assert(!snap().api.enabled && !snap().api.listening, "API unexpectedly enabled at startup");
      const view = await svc.api.setServer({ enabled: true, port });
      assert(view.listening && view.remote.state === "off", "expected only the loopback API");
      const bound = await listeners(port);
      if (process.platform === "darwin" || process.platform === "win32") {
        assert(bound.length && bound.every((a) => a === `127.0.0.1:${port}`), `unexpected listeners: ${bound}`);
      }
      const health = await rawCall(port, "GET", "/v1/health", {});
      assert(health.status === 200 && health.json.instance === svc.api.instanceId, "wrong API instance");
      const { key, view: created } = svc.api.createKey({ name: "local self-test", scopes: ["read"], dailyCap: 0 });
      try {
        const headers = { authorization: `Bearer ${key}`, accept: "application/json, text/event-stream" };
        const status = await rawCall(port, "GET", "/v1/status", headers);
        assert(status.status === 200 && status.json.queue.queued === 0, "unexpected status");
        const unauthorized = await rawCall(port, "GET", "/v1/status", {});
        assert(unauthorized.status === 401, "unauthenticated status was not rejected");
        const rpc = (method: string, params = {}) => rawCall(port, "POST", "/mcp", headers, { jsonrpc: "2.0", id: 1, method, params });
        const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "local", version: "1" } });
        assert(init.json.result.serverInfo.name === "flow-studio", "MCP initialization failed");
        const tools = (await rpc("tools/list")).json.result.tools as { name: string }[];
        assert(tools.map((t) => t.name).join() === MCP_TOOLS.map(([name]) => name).join(), "unexpected tool list");
        return { url, bound, status: status.status, unauthorized: unauthorized.status, tools: tools.length };
      } finally {
        svc.api.revokeKey(created.id);
      }
    });
    if (online) {
      for (const mode of ["plain", "control"] as const) {
        await step(`Chrome ${mode}`, async () => {
          const { id } = await svc.createProfile({ name: `Mac test ${mode}`, avatar: 1, note: "", proxy: { mode: "none" } });
          await svc.startChrome(id, { mode, url });
          const pid = svc.debugPid(id);
          assert(pid, "no Chrome process");
          const exits: { code: number | null; signal: string | null; requested: boolean }[] = [];
          svc.debugWatchExit(id, (exit) => exits.push(exit));
          try {
            const cmd = await commandLine(pid);
            if (process.platform === "darwin") assert(cmd.includes(path.join(dataDir, "profiles", id)), "wrong Chrome data directory");
            if (cmd) assert(cmd.includes("--remote-debugging-pipe") === (mode === "control"), "unexpected debugging mode");
            if (mode === "plain" && process.platform === "darwin") {
              // Plain mode has no CDP readiness event. Let the new profile finish initializing before quitting.
              const ready = await waitFor(() => svc.debugCookieNames(id).catch(() => null), 20_000);
              assert(ready, "plain Chrome did not initialize its profile");
            }
            await svc.focusChrome(id);
            if (mode === "control") {
              assert(await svc.tileWindows() === 1, "could not tile Chrome");
              await svc.parkChrome(id);
              const at = Date.now();
              const frame = await waitFor(() => (svc.getFrame(id)?.at ?? 0) > at && svc.getFrame(id), 15_000);
              assert(frame && frame.width > 0, "missing parked frame");
              assert(await parked(id, Boolean(await svc.debugEvaluate(id, "screenX + outerWidth <= 0"))), "Chrome did not park");
              await checkParkedPicture(id);
              await inWindow(`document.querySelector('nav button[aria-keyshortcuts$="+6"]').click()`);
              const drawn = await waitFor(() => inWindow<boolean>(`
                Boolean(document.querySelector('nav button[aria-keyshortcuts$="+6"][aria-current="page"]')) &&
                [...document.querySelectorAll('button[aria-label*="Mac test control"] img')].some(i =>
                  i.src.startsWith('data:image/jpeg') && i.naturalWidth > 0 && i.clientWidth > 0)
              `), 10_000);
              assert(drawn, "browser wall did not display a frame");
              await inWindow("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))");
              fs.writeFileSync(path.join(reportDir, "wall.png"), (await win.webContents.capturePage()).toPNG());
            }
          } finally {
            await svc.stopChrome(id);
          }
          assert(prof(id)?.chrome.state === "stopped" && !svc.debugPid(id), "Chrome still active");
          assert(!(await commandLine(pid)), "Chrome process outlived stop");
          const exit = exits[0];
          assert(exit?.requested && exit.code === 0 && !exit.signal, `unclean Chrome exit: ${JSON.stringify(exit)}`);
          return { pid, stopped: true, exit, wall: mode === "control" };
        });
      }
    }
    await svc.api.setServer({ enabled: false, port });
    const { platform, version, chrome, vault } = snap().env;
    const failed = steps.filter((s) => !s.ok).length;
    fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify({ platform, version, chrome, vault, dataDir, failed, steps }, null, 2));
    return failed ? 1 : 0;
  }

  // Local upstream proxy that insists on credentials — proves the forwarder injects them.
  const user = "selftest";
  const pass = randomBytes(18).toString("base64url");
  const seen = { ok: 0, rejected: 0 };
  /** Hosts this proxy answers slowly (ms before the tunnel opens) — a slow residential proxy (AC-JOB-03). */
  const slow = new Map<string, number>();
  const upstream = new Server({
    port: 0,
    host: "127.0.0.1",
    verbose: false,
    prepareRequestFunction: async ({ username, password, hostname }) => {
      if (username !== user || password !== pass) {
        seen.rejected++;
        return { requestAuthentication: true, failMsg: "bad credentials" };
      }
      seen.ok++;
      const delay = slow.get(hostname);
      if (delay) await wait(delay);
      return {};
    },
  });
  await upstream.listen();
  const upPort = upstream.port;
  let upstreamOpen = true;

  async function logoSteps(profileId: string) {
    await step("logo remover is bundled", async () => {
      assert(snap().env.logoEngine === true, "logo engine files are missing from this build");
      return { available: true };
    });

    if (o.logoDir) {
      // Optional: real Flow videos (logo included) cleaned by the bundled engine in its hidden window ("Xoá logo Gemini").
      const store = (svc as unknown as { deps: { store: Store } }).deps.store;
      const work = path.join(reportDir, "logo");
      fs.mkdirSync(work, { recursive: true });
      const videos = fs.readdirSync(o.logoDir).filter((f) => f.toLowerCase().endsWith(".mp4")).sort();
      for (const name of videos) {
        await step(`logo removal: ${name}`, async () => {
          const file = path.join(work, name);
          fs.copyFileSync(path.join(o.logoDir!, name), file);
          const before = fs.readFileSync(file);
          const sha = createHash("sha256").update(before).digest("hex");
          const jobId = randomUUID();
          const outId = randomUUID();
          store.insertJobs([{ id: jobId, batchId: jobId, profileId: profileId || null, pool: profileId ? [profileId] : [], pinned: false, spec: { mode: "video_text", prompt: "self-test logo (never sent)", model: "omni-1.1-flash", aspect: "16:9", count: 1, resolution: "360p", durationSec: 4 }, estimate: 0 }], Date.now());
          store.updateJob(jobId, { status: "done", updatedAt: Date.now() });
          store.insertOutput({ id: outId, jobId, index: 0, kind: "video", file, bytes: before.length, sha256: sha, mime: "video/mp4", mediaId: `selftest-${outId}`, createdAt: Date.now(), durationMs: await probeVideoDuration(file).catch(() => null) });
          const s = Date.now();
          svc.cleanOutputLogo(outId);
          const done = await waitFor(() => {
            const r = store.getOutput(outId);
            return r && r.logoState !== "pending" ? r : null;
          }, 20 * 60_000, 1000);
          assert(done, "logo removal did not finish in 20 min");
          // Fixture naming: "*nologo*" has no visible logo and must stay untouched; every other video has one.
          const expected = /nologo/i.test(name) ? "none" : "removed";
          assert(done.logoState === expected, `expected ${expected}, got ${done.logoState} (${done.logoNote ?? ""})`);
          if (done.logoState === "removed") {
            assert(done.originalFile && createHash("sha256").update(fs.readFileSync(done.originalFile)).digest("hex") === sha, "original not kept byte for byte");
            assert(createHash("sha256").update(fs.readFileSync(file)).digest("hex") === done.sha256, "library file does not match the recorded hash");
          } else {
            assert(createHash("sha256").update(fs.readFileSync(file)).digest("hex") === sha, "video changed although the logo was not removed");
          }
          const after = fs.statSync(file).size;
          const ms = await probeVideoDuration(file).catch(() => null);
          return { state: done.logoState, note: done.logoNote, ms: Date.now() - s, bytesIn: before.length, bytesOut: after, durationMs: ms, original: done.originalFile ? path.relative(reportDir, done.originalFile) : null };
        });
      }
    }
  }

  if (o.logoOnly) {
    await logoSteps("");
    const failedOnly = steps.filter((x) => !x.ok).length;
    fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify({ app: "Flow Studio", version: snap().env.version, startedAt: new Date(t0).toISOString(), durationMs: Date.now() - t0, passed: steps.length - failedOnly, failed: failedOnly, steps }, null, 2));
    await upstream.close(true).catch(() => {});
    return failedOnly === 0 ? 0 : 1;
  }

  const env = snap().env;
  let A = "";
  let B = "";
  let C = "";
  let E = "";

  await step("environment", async () => {
    assert(env.chrome.found, `Chrome not found (${env.chrome.path ?? "no path"})`);
    assert(env.vault.available, "OS encryption unavailable");
    return {
      chrome: env.chrome,
      vault: env.vault,
      platform: env.platform,
      electron: process.versions.electron,
      node: process.versions.node,
      dataDir,
    };
  });

  await step("create profile with authenticated proxy", async () => {
    const p = await svc.createProfile({
      name: "Kiểm thử A",
      avatar: 1,
      note: "self-test",
      proxy: { mode: "set", raw: `http://${user}:${pass}@127.0.0.1:${upPort}` },
    });
    A = p.id;
    const json = JSON.stringify(snap());
    assert(!json.includes(pass), "password leaked into snapshot");
    await wait(300);
    const raw = ["flow-studio.db", "flow-studio.db-wal"]
      .map((f) => path.join(dataDir, f))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f));
    assert(raw.length > 0, "database file missing");
    assert(!raw.some((b) => b.includes(Buffer.from(pass))), "password stored in plain text");
    return { hasPassword: p.proxy?.hasPassword, masked: true };
  });

  await step("proxy check through forwarder", async () => {
    const r = await svc.checkProxy({ profileId: A });
    assert(r.ok, `check failed: ${r.error}`);
    assert(seen.ok > 0, "upstream never saw authenticated traffic");
    return { ip: r.ip, country: r.country, latencyMs: r.latencyMs, upstreamAuthOk: seen.ok };
  });

  await step("proxy check with wrong password is rejected", async () => {
    const r = await svc.checkProxy({ raw: `http://${user}:wrong@127.0.0.1:${upPort}` });
    assert(!r.ok, "wrong password was accepted");
    assert(r.error?.includes("407"), `wrong password reported as "${r.error}"`);
    return { error: r.error };
  });

  await step("open Chrome for profile (proxy)", async () => {
    await svc.startChrome(A, { url: "https://example.com/" });
    const p = prof(A);
    assert(p?.chrome.state === "running", `state ${p?.chrome.state}`);
    const pid = svc.debugPid(A);
    const cmd = pid ? await commandLine(pid) : "";
    if (cmd) {
      assert(cmd.includes("--remote-debugging-pipe"), "no --remote-debugging-pipe");
      assert(!cmd.includes("--remote-debugging-port"), "debugging port exposed");
      assert(
        cmd.includes(`--proxy-server=http://127.0.0.1:${svc.debugForwarderPort(A)}`),
        "proxy is not the loopback forwarder",
      );
      assert(
        cmd.includes(`--user-data-dir=${path.join(dataDir, "profiles", A)}`),
        "wrong user-data-dir",
      );
      assert(!cmd.includes(pass), "password on the command line");
      assert(!cmd.includes("--host-resolver-rules"), "warning-causing resolver flag is still present");
      assert(!cmd.includes("--test-type") && !cmd.includes("--disable-infobars"), "warnings are being hidden with a workaround");
    }
    return { tabs: p?.chrome.tabs.length, commandLineVerified: !!cmd };
  });

  await step("page loads through the proxy without the warning-causing resolver flag", async () => {
    let t: unknown = null;
    for (let i = 0; i < 40 && t !== "Example Domain"; i++) {
      t = await svc.debugEvaluate(A, "document.title");
      await wait(250);
    }
    assert(t === "Example Domain", `page did not load (title ${String(t)})`);
    return { title: t };
  });

  await step("time zone and language match the proxy exit", async () => {
    const applied = prof(A)?.network.applied;
    assert(applied?.timezone, "no time zone applied for a proxied profile");
    // Chrome canonicalises some IDs (Asia/Ho_Chi_Minh → Asia/Saigon, as on a real machine): compare in the page's own ICU.
    const page = JSON.parse(
      String(
        await svc.debugEvaluate(
          A,
          `JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, expected: new Intl.DateTimeFormat("en-US", { timeZone: ${JSON.stringify(applied.timezone)} }).resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale, languages: navigator.languages, offset: new Date().getTimezoneOffset() })`,
        ),
      ),
    ) as { tz: string; expected: string; locale: string; languages: string[]; offset: number };
    assert(
      page.tz === page.expected,
      `page time zone ${page.tz} ≠ ${applied.timezone} (${page.expected})`,
    );
    const lang = applied.languages?.[0];
    if (lang) {
      assert(page.languages[0] === lang, `navigator.languages[0] ${page.languages[0]} ≠ ${lang}`);
      const ui = chromeUiLocale(lang) ?? lang;
      assert(
        page.locale.split("-")[0] === ui.split("-")[0],
        `Intl locale ${page.locale} does not follow ${ui}`,
      );
    }
    return { applied, page };
  });

  await step("WebRTC reveals no address outside the proxy", async () => {
    const raw = await svc.debugEvaluate(
      A,
      "new Promise(r=>{try{const pc=new RTCPeerConnection({iceServers:[{urls:'stun:stun.l.google.com:19302'}]});const c=[];pc.onicecandidate=e=>{if(e.candidate)c.push(e.candidate.candidate);else r(JSON.stringify(c))};pc.createDataChannel('x');pc.createOffer().then(o=>pc.setLocalDescription(o));setTimeout(()=>r(JSON.stringify(c)),5000)}catch(e){r(JSON.stringify(['error '+e.message]))}})",
    );
    const candidates = JSON.parse(String(raw ?? "[]")) as string[];
    const leaks = candidates.filter(
      (c) => / typ (srflx|prflx|relay)/.test(c) || / (\d{1,3}\.){3}\d{1,3} \d+ typ host/.test(c),
    );
    assert(leaks.length === 0, `WebRTC exposed ${leaks.length} address(es)`);
    return { candidates: candidates.length };
  });

  await step("Kiểm danh tính: the page sees the proxy's IP, country, clock and language, WebRTC shows nothing", async () => {
    const tabsBefore = prof(A)?.chrome.tabs.length ?? 0;
    const r = await svc.checkIdentity(A);
    const rows = Object.fromEntries(r.rows.map((x) => [x.key, x.status]));
    assert(r.overall === "ok", `overall ${r.overall}: ${r.rows.filter((x) => x.status !== "ok").map((x) => `${x.key} ${x.note}`).join(" | ")}`);
    const after = await waitFor(() => (prof(A)?.chrome.tabs.length ?? 0) === tabsBefore, 5000);
    assert(after, "the probe tab was left open");
    assert(!JSON.stringify(r).match(/\b(\d{1,3}\.){3}\d{1,3}\b(?!\.\*)/), "a full IP address is in the report");
    return { rows, summary: r.summary };
  });

  await step("live thumbnail", async () => {
    const f = await waitFor(() => svc.getFrame(A), 15_000);
    assert(f, "no frame within 15 s");
    fs.writeFileSync(
      path.join(reportDir, "frame-profile-a.jpg"),
      Buffer.from(f.src.split(",")[1] ?? "", "base64"),
    );
    return { width: f.width, height: f.height };
  });

  // Parked Chrome stays out of view while watched in the app.
  const windowState = async () =>
    JSON.parse(
      String(
        await svc.debugEvaluate(
          A,
          process.platform === "darwin"
            ? "JSON.stringify({n:null,x:screenX,y:screenY,w:outerWidth,vis:document.visibilityState})"
            : "new Promise(r=>{let n=0;const f=()=>{n++;if(performance.now()-t<1000)requestAnimationFrame(f);else r(JSON.stringify({n,x:screenX,y:screenY,w:outerWidth,vis:document.visibilityState}))};const t=performance.now();requestAnimationFrame(f)})",
        ),
      ),
    ) as { n: number | null; x: number; y: number; w: number; vis: string };
  await step("Chrome opens parked and the live picture updates", async () => {
    assert(prof(A)?.chrome.parked === true, "profile not reported as parked");
    const st = await windowState();
    assert(await parked(A, st.x + st.w <= 0), `window still on screen at x=${st.x} (w=${st.w})`);
    if (process.platform === "darwin") {
      await checkParkedPicture(A);
    } else {
      assert(st.vis === "visible", `page is ${st.vis} while parked`);
      assert(st.n !== null && st.n >= 20, `only ${st.n} animation frames in 1 s while parked`);
    }
    const before = svc.getFrame(A)?.at ?? 0;
    const fresh = await waitFor(() => (svc.getFrame(A)?.at ?? 0) > before && svc.getFrame(A), 15_000);
    assert(fresh, "no new live frame while parked");
    const pid = svc.debugPid(A) ?? 0;
    if (process.platform === "win32") {
      const hidden = await waitFor(async () => ((await hiddenTaskbarWindows(pid)) > 0 ? 1 : 0), 15_000);
      assert(hidden, "parked Chrome still has a taskbar button");
    }
    return { ...st, taskbarHidden: process.platform === "win32" ? true : undefined, frame: { width: fresh.width, height: fresh.height } };
  });

  await step("taking control brings the parked window on screen, and it parks again", async () => {
    await svc.focusChrome(A);
    assert(prof(A)?.chrome.parked === false, "still reported as parked");
    const out = await windowState();
    assert(out.x >= 0 && out.x < 4000, `window not on screen (x=${out.x})`);
    const pid = svc.debugPid(A) ?? 0;
    if (process.platform === "win32") assert(await waitFor(async () => ((await hiddenTaskbarWindows(pid)) === 0 ? 1 : 0), 15_000), "Chrome brought out has no taskbar button");
    await svc.parkChrome(A);
    const back = await windowState();
    assert(await parked(A, back.x + back.w <= 0), `window not parked again (x=${back.x})`);
    assert(prof(A)?.chrome.parked === true, "not reported as parked");
    return { shownAt: out.x, parkedAt: back.x };
  });

  // In-frame control (user request 03/11): the parked Chrome is used straight from the app's picture, like Muse.
  await step("the parked Chrome is used from the app's picture: click, type, keys, scroll, upload", async () => {
    assert(prof(A)?.chrome.parked === true, "not parked before in-frame control");
    await svc.debugEvaluate(
      A,
      `(()=>{document.body.innerHTML='<input id=t style="position:fixed;left:0;top:0;width:100vw;height:40vh;font-size:32px"><input id=f type=file style="position:fixed;left:0;top:45vh;width:100vw;height:20vh"><div style="height:400vh"></div>';window.scrollTo(0,0);return true})()`,
    );
    const tabId = svc.getFrame(A)?.tabId;
    assert(tabId, "no live picture to control");
    const at = (x: number, y: number) => ({ tabId, x, y, button: "left", modifiers: 0 });
    const click = async (x: number, y: number) => {
      await svc.sendInput(A, { kind: "mouse", action: "down", ...at(x, y), buttons: 1, clicks: 1 });
      await svc.sendInput(A, { kind: "mouse", action: "up", ...at(x, y), buttons: 0, clicks: 1 });
    };
    const before = svc.getFrame(A)?.at ?? 0;
    await click(0.5, 0.2);
    const fresh = await waitFor(() => (svc.getFrame(A)?.at ?? 0) > before && svc.getFrame(A), 1500);
    assert(fresh, "the picture did not refresh right after the click");
    await svc.sendInput(A, { kind: "text", tabId, text: "Xin chào ă" });
    await svc.sendInput(A, { kind: "key", tabId, key: "Backspace", modifiers: 0 });
    const typed = String(await svc.debugEvaluate(A, "document.activeElement && document.activeElement.id + '|' + document.activeElement.value"));
    assert(typed === "t|Xin chào ", `typing did not reach the box (${typed})`);
    await svc.sendInput(A, { kind: "key", tabId, key: "a", modifiers: 2 });
    await svc.sendInput(A, { kind: "text", tabId, text: "OK" });
    const replaced = String(await svc.debugEvaluate(A, "document.getElementById('t').value"));
    assert(replaced === "OK", `Ctrl+A did not select all (${replaced})`);
    await svc.sendInput(A, { kind: "wheel", tabId, x: 0.5, y: 0.85, dx: 0, dy: 600, modifiers: 0 });
    const scrolled = await waitFor(async () => Number(await svc.debugEvaluate(A, "scrollY")) > 0, 3000);
    assert(scrolled, "scrolling did not reach the page");
    // Upload buttons open the app's picker (the native dialog would open off-screen); the self-test answers it.
    const deps = (svc as unknown as { deps: { pickFiles?: (o: { multiple: boolean; title: string }) => Promise<string[]> } }).deps;
    const real = deps.pickFiles;
    const asked: boolean[] = [];
    deps.pickFiles = async (o) => {
      asked.push(o.multiple);
      return [path.join(reportDir, "frame-profile-a.jpg")];
    };
    try {
      await click(0.5, 0.55);
      const filled = await waitFor(async () => Number(await svc.debugEvaluate(A, "document.getElementById('f').files.length")) === 1, 8000);
      assert(filled, `the upload did not get the picked file (picker asked ${asked.length}×)`);
    } finally {
      deps.pickFiles = real;
    }
    const st = await windowState();
    assert(await parked(A, st.x + st.w <= 0) && prof(A)?.chrome.parked === true, `controlling from the picture moved the window on screen (x=${st.x})`);
    return { typed, replaced, picker: asked, parkedAt: st.x };
  });

  await step("staged image is served to the app window only through fsmedia://", async () => {
    const shot = path.join(reportDir, "frame-profile-a.jpg");
    assert(fs.existsSync(shot), "no frame to stage");
    const [asset] = await svc.stageImages([shot]);
    assert(asset && /^[0-9a-f]{32}$/.test(asset.token), "no asset token");
    const width = (await win.webContents.executeJavaScript(
      `new Promise(r=>{const i=new Image();i.onload=()=>r(i.naturalWidth);i.onerror=()=>r(-1);i.src=${JSON.stringify(asset.url)}})`,
    )) as number;
    assert(width > 0, "the app window could not load the staged image");
    const bogus = (await win.webContents.executeJavaScript(
      `new Promise(r=>{const i=new Image();i.onload=()=>r(i.naturalWidth);i.onerror=()=>r(-1);i.src="fsmedia://asset/${"0".repeat(32)}"})`,
    )) as number;
    assert(bogus === -1, "an unknown asset id was served");
    return { token: asset.token.slice(0, 8), width };
  });

  await step("Nghe thử: Flow's sample of a preset voice comes through the profile's proxy, plays in the app, then plays from disk (AC-VOI-04)", async () => {
    const before = seen.ok;
    const first = await svc.previewVoice("Sulafat");
    assert(!first.cached && first.url === "fsmedia://voice/Sulafat", `first preview ${JSON.stringify(first)}`);
    assert(seen.ok > before, "the sample did not come through the profile's proxy");
    const duration = await inWindow<number>(
      `new Promise(r=>{const a=new Audio();a.onloadedmetadata=()=>r(a.duration);a.onerror=()=>r(-1);a.src=${JSON.stringify(first.url)}})`,
      20_000,
    );
    assert(duration > 3 && duration < 20, `sample duration ${duration}`);
    const viaProxy = seen.ok;
    const again = await svc.previewVoice("Sulafat");
    assert(again.cached && seen.ok === viaProxy, "the second preview went to the network");
    const bogus = await inWindow<number>(`new Promise(r=>{const a=new Audio();a.onloadedmetadata=()=>r(1);a.onerror=()=>r(-1);a.src="fsmedia://voice/Achernar"})`, 10_000);
    assert(bogus === -1, "a voice never fetched was served");
    let refused = false;
    try {
      await svc.previewVoice("..\\..\\flow-studio.db");
    } catch (e) {
      refused = e instanceof StudioError && e.code === "invalid";
    }
    assert(refused, "a path was accepted as a voice id");
    return { seconds: Math.round(duration * 100) / 100, cachedSecond: again.cached };
  });

  await step("Studio inputs: a frame drawn on a canvas from fsmedia:// becomes an asset (Dùng làm khung đầu)", async () => {
    const shot = path.join(reportDir, "frame-profile-a.jpg");
    const [asset] = await svc.stageImages([shot]);
    assert(asset, "no staged image");
    const dataUrl = (await win.webContents.executeJavaScript(
      `new Promise(r=>{const i=new Image();i.crossOrigin="anonymous";i.onload=()=>{try{const c=document.createElement("canvas");c.width=i.naturalWidth;c.height=i.naturalHeight;c.getContext("2d").drawImage(i,0,0);r(c.toDataURL("image/png"))}catch(e){r("ERR "+e.name)}};i.onerror=()=>r("ERR load");i.src=${JSON.stringify(asset.url)}})`,
    )) as string;
    assert(dataUrl.startsWith("data:image/png;base64,"), `canvas read refused: ${dataUrl.slice(0, 40)}`);
    const png = new Uint8Array(Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"));
    const frame = await svc.stageImageData("khung-cuoi.png", png);
    assert(/^[0-9a-f]{32}$/.test(frame.token) && frame.bytes === png.length, "frame not staged");
    return { pngBytes: png.length };
  });

  await step("Studio: video to edit (length from header, rights tick), character and sync jobs wait while paused", async () => {
    await svc.setQueuePaused(true);
    const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const box = (t: string, body: number[]) => [...u32(8 + body.length), ...[...t].map((c) => c.charCodeAt(0)), ...body];
    const mvhd = box("mvhd", [0, 0, 0, 0, ...u32(0), ...u32(0), ...u32(1000), ...u32(12_000), ...new Array(80).fill(0)]);
    const mp4 = path.join(reportDir, "selftest-edit.mp4");
    fs.writeFileSync(mp4, Buffer.from([...box("ftyp", [105, 115, 111, 109, 0, 0, 2, 0]), ...box("moov", mvhd)]));
    const v = await svc.stageVideo(mp4);
    fs.rmSync(mp4, { force: true });
    assert(v.durationMs === 12_000 && !v.rightsConfirmed, `video ${v.durationMs} ${v.rightsConfirmed}`);
    const edit = { base: { mode: "video_edit" as const, model: "omni-1.1-flash" as const, aspect: "16:9" as const, count: 1 as const, editVideo: v.token }, prompts: ["self-test (never sent)"], profileIds: [A], distribute: "spread" as const, origin: "studio" as const };
    let refused = false;
    try {
      await svc.addJobs(edit);
    } catch (e) {
      refused = e instanceof StudioError;
    }
    assert(refused, "an edit without the rights tick was queued");
    await svc.confirmAssetRights(v.token);
    const [ej] = await svc.addJobs(edit);
    assert(ej && ej.status === "queued" && ej.origin === "studio" && ej.estimate === EDIT_PRICE_UPLOAD, `edit job ${ej?.status} ${ej?.estimate}`);
    const [img] = await svc.stageImages([path.join(reportDir, "frame-profile-a.jpg")]);
    const c = await svc.saveCharacter({ name: "Kiểm thử Bà Tư", personality: "self-test", portrait: img!.token, body: null, voice: { kind: "preset", preset: "Sulafat" } });
    const [sj] = await svc.syncCharacters([c.id], [A]);
    assert(sj && sj.status === "queued" && sj.estimate === 0 && sj.pinned && sj.spec.mode === "character_sync", `sync job ${sj?.status}`);
    await wait(2000);
    assert(snap().jobs.filter((j) => j.id === ej.id || j.id === sj.id).every((j) => j.status === "queued"), "a paused queue started a job");
    for (const id of [ej.id, sj.id]) await svc.cancelJob(id);
    await svc.removeJobs([ej.id, sj.id]);
    await svc.deleteCharacter(c.id);
    assert(!snap().characters.some((x) => x.id === c.id), "character not deleted");
    await svc.setQueuePaused(false);
    return { videoMs: v.durationMs, character: c.id.slice(0, 10) };
  });

  await step("queue: a job waits while paused and is cancelled without touching Flow", async () => {
    await svc.setQueuePaused(true);
    const [job] = await svc.addJobs({ base: { mode: "image", model: "nano-banana-2.1", aspect: "16:9", count: 1 }, prompts: ["self-test (never sent)"], profileIds: [A], distribute: "spread" });
    assert(job && job.status === "queued" && job.estimate === 0, `job ${job?.status}`);
    await wait(2500);
    assert(snap().jobs.find((j) => j.id === job.id)?.status === "queued", "a paused queue started the job");
    await svc.cancelJob(job.id);
    assert(snap().jobs.find((j) => j.id === job.id)?.status === "cancelled", "cancel did not stick");
    await svc.removeJobs([job.id]);
    assert(!snap().jobs.some((j) => j.id === job.id), "job not removed");
    await svc.setQueuePaused(false);
    return { ok: true };
  });

  await step("tabs: open, switch, close", async () => {
    await svc.openUrl(A, "https://www.wikipedia.org/", { newTab: true });
    const two = await waitFor(() => (prof(A)?.chrome.tabs.length ?? 0) >= 2 && prof(A), 8000);
    assert(two, "new tab not listed");
    const tabs = prof(A)!.chrome.tabs;
    const first = tabs[0]!;
    const second = tabs[tabs.length - 1]!;
    await svc.activateTab(A, first.id);
    assert(prof(A)?.chrome.tabs.find((t) => t.active)?.id === first.id, "activate did not switch");
    await svc.closeTab(A, second.id);
    const one = await waitFor(() => prof(A)?.chrome.tabs.length === 1 && prof(A), 8000);
    assert(one, "closed tab still listed");
    return { titles: tabs.map((t) => t.title) };
  });

  await step("Mở trong Flow: the item opens in a new tab of the profile's parked Chrome, shown in the app's view (AC-PRJ-06)", async () => {
    const store = (svc as unknown as { deps: { store: Store } }).deps.store;
    const jobId = randomUUID();
    const outId = randomUUID();
    const projectId = "00000000-5e1f-4e57-8000-000000000001";
    const itemId = "00000000-5e1f-4e57-8000-000000000002";
    store.insertJobs([{ id: jobId, batchId: jobId, profileId: A, pool: [A], pinned: false, spec: { mode: "image", prompt: "self-test (never sent)", model: "nano-banana-2.1", aspect: "16:9", count: 1 }, estimate: 0 }], Date.now());
    store.updateJob(jobId, { status: "done", flow: { projectId, outputs: [{ mediaId: "selftest-media", itemId }] }, updatedAt: Date.now() });
    store.insertOutput({ id: outId, jobId, index: 0, kind: "image", file: path.join(reportDir, "frame-profile-a.jpg"), bytes: 1, sha256: "selftest", mime: "image/jpeg", mediaId: "selftest-media", createdAt: Date.now() });
    try {
      const tabsBefore = new Set((prof(A)?.chrome.tabs ?? []).map((t) => t.id));
      const r = await svc.openOutputInFlow(outId);
      assert(r.profileId === A, `opened on ${r.profileId}`);
      const want = `https://flow.google.com/project/${projectId}/edit/${itemId}`;
      const opened = await waitFor(() => {
        const t = prof(A)?.chrome.tabs.find((x) => !tabsBefore.has(x.id));
        return t && t.active ? t : null;
      }, 15_000);
      assert(opened, "no new active tab for the item");
      const url = String(
        (await waitFor(async () => {
          const u = String(await svc.debugEvaluate(A, "location.href").catch(() => ""));
          return u.startsWith("https://") ? u : null;
        }, 30_000)) ?? "",
      );
      // Flow may send a signed-out profile on to Google's sign-in, which then names the item in its continue URL.
      assert(url.startsWith(want) || decodeURIComponent(url).includes(`/project/${projectId}`) || /accounts\.google\.com|labs\.google/.test(url), `tab shows ${url.slice(0, 120)}`);
      const st = await windowState();
      assert(await parked(A, st.x + st.w <= 0) && prof(A)?.chrome.parked === true, `opening the item brought Chrome on screen (x=${st.x})`);
      const frame = await waitFor(() => {
        const f = svc.getFrame(A);
        return f && f.tabId === opened.id ? f : null;
      }, 20_000);
      assert(frame, "the app's view did not show the item's tab");
      await svc.closeTab(A, opened.id);
      await waitFor(() => !prof(A)?.chrome.tabs.some((t) => t.id === opened.id) && prof(A), 8000);
      return { tab: opened.title.slice(0, 40), urlStart: url.slice(0, 48), parked: true, appViewTab: frame.tabId === opened.id };
    } finally {
      await svc.removeJobs([jobId]).catch(() => {});
    }
  });

  await step("slow proxy: opening a page does not fail on Chrome's late Page.navigate reply (AC-JOB-03)", async () => {
    slow.set("example.org", 12_000);
    const tab = await (svc as unknown as { workTab(id: string): Promise<import("./chrome/tab").TabControl> }).workTab(A);
    try {
      const t0 = Date.now();
      await tab.navigate("https://example.org/", 3000);
      const returned = Date.now() - t0;
      assert(returned < 8000, `navigate held the job ${returned} ms`);
      let title: unknown = null;
      for (let i = 0; i < 120 && title !== "Example Domain"; i++) {
        title = await tab.evaluate("document.title").catch(() => null);
        if (title !== "Example Domain") await wait(250);
      }
      const loaded = Date.now() - t0;
      assert(title === "Example Domain", `page never loaded through the slow proxy (title ${String(title)})`);
      assert(loaded >= 10_000, `the proxy was not slow (${loaded} ms)`);
      return { navigateReturnedMs: returned, pageLoadedMs: loaded };
    } finally {
      slow.delete("example.org");
      tab.dispose();
      if ((prof(A)?.chrome.tabs.length ?? 0) > 1) {
        await svc.closeTab(A, tab.targetId).catch(() => {});
        await waitFor(() => prof(A)?.chrome.tabs.length === 1 && prof(A), 8000).catch(() => null);
      }
    }
  });

  await step("Chrome's own downloads are paused while the app fetches a result, then given back", async () => {
    // The 1080p step opens Flow's Download menu, which also starts a browser download; the app denies it and must
    // restore normal downloads afterwards. Real Chrome must accept both commands over the pipe.
    const tab = await (svc as unknown as { workTab(id: string): Promise<import("./chrome/tab").TabControl> }).workTab(A);
    try {
      await tab.setDownloads("deny");
      await tab.setDownloads("default");
    } finally {
      tab.dispose();
    }
    if ((prof(A)?.chrome.tabs.length ?? 0) > 1) {
      await svc.closeTab(A, tab.targetId);
      await waitFor(() => prof(A)?.chrome.tabs.length === 1 && prof(A), 8000);
    }
    return { ok: true };
  });

  await step("tile Chrome windows", async () => {
    const n = await svc.tileWindows();
    assert(n === 1, `moved ${n} windows`);
    return { moved: n };
  });

  await step("session reading is conservative", async () => {
    const s = await svc.refreshSession(A);
    assert(s !== "signed_in", "fresh profile reported as signed in");
    return { state: s };
  });

  await step("UI screenshots", async () => {
    await wait(1500);
    const shots: string[] = [];
    for (const [key, name] of [
      ["1", "ui-studio.png"],
      ["2", "ui-queue.png"],
      ["3", "ui-library.png"],
      ["4", "ui-characters.png"],
      ["5", "ui-profiles.png"],
      ["6", "ui-screens.png"],
    ] as const) {
      await win.webContents.executeJavaScript(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", ctrlKey: true })); true`,
      );
      await wait(2500);
      const img = await win.webContents.capturePage();
      if (!img.isEmpty()) {
        fs.writeFileSync(path.join(reportDir, name), img.toPNG());
        shots.push(name);
      }
    }
    return { shots };
  });

  await step("empty Studio: three suggestions; a suggestion only fills the box (AC-STU-01)", async () => {
    const jobsBefore = snap().jobs.length;
    const r = await inWindow<{ tips: number; text: string; box: string | null; turns: number }>(`(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true }));
      await new Promise((res) => setTimeout(res, 800));
      const tips = [...document.querySelectorAll("button")].filter((b) => b.textContent.includes("Gợi ý ·"));
      const text = tips[0] ? tips[0].querySelector("span:last-child").textContent : "";
      tips[0] && tips[0].click();
      await new Promise((res) => setTimeout(res, 400));
      const box = document.querySelector('textarea[aria-label^="Câu lệnh"]');
      return { tips: tips.length, text, box: box ? box.value : null, turns: document.querySelectorAll('article[aria-label^="Lượt "]').length };
    })()`);
    await wait(800);
    assert(r.tips === 3 && r.text && r.box === r.text && r.turns === 0, JSON.stringify(r));
    assert(snap().jobs.length === jobsBefore, "a suggestion made a job");
    await inWindow(`(() => { const b = document.querySelector('textarea[aria-label^="Câu lệnh"]'); if (b) { const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; set.call(b, ""); b.dispatchEvent(new Event("input", { bubbles: true })); } return true; })()`);
    return { tips: r.tips, filled: r.box?.slice(0, 40) };
  });

  await step("Studio opens on 1,000 saved turns within 500 ms (median of 5, AC-STU-13)", async () => {
    // Seeded straight into the throw-away store as finished one-image turns, timed in the real window, then removed.
    const store = (svc as unknown as { deps: { store: Store } }).deps.store;
    const pic = path.join(reportDir, "selftest-turn.jpg");
    fs.copyFileSync(path.join(reportDir, "frame-profile-a.jpg"), pic);
    const ids: string[] = [];
    const base = Date.now() - 1000 * 60_000;
    for (let chunk = 0; chunk < 10; chunk++) {
      const jobs = Array.from({ length: 100 }, (_, k) => {
        const n = chunk * 100 + k;
        const id = randomUUID();
        ids.push(id);
        return { id, batchId: randomUUID(), profileId: A, pool: [A], pinned: false, spec: { mode: "image" as const, model: "nano-banana-2.1" as const, aspect: "16:9" as const, count: 1 as const, prompt: `Kiểm thử 1000 lượt #${n}` }, estimate: 0, origin: "studio" as const };
      });
      jobs.forEach((j, k) => {
        const at = base + (chunk * 100 + k) * 60_000;
        store.insertJobs([j], at);
        store.updateJob(j.id, { status: "done", startedAt: at, finishedAt: at + 30_000, updatedAt: at + 30_000 });
        store.insertOutput({ id: randomUUID(), jobId: j.id, index: 0, kind: "image", file: pic, bytes: fs.statSync(pic).size, sha256: "selftest", mime: "image/jpeg", mediaId: `selftest-${chunk}-${k}`, createdAt: at + 30_000, projectId: null, width: 1280, height: 720, durationMs: null, variant: "original", favorite: false, deletedAt: null });
      });
    }
    try {
      (svc as unknown as { publish(): void }).publish();
      await wait(1500);
      const runs = await inWindow<{ out: number[]; first: number; more: number }>(`(async () => {
        // Polls with a short timer (not animation frames) so a stalled window fails instead of waiting forever.
        const until = (f) => new Promise((res, rej) => { const t0 = performance.now(); const tick = () => f() ? res() : performance.now() - t0 > 15000 ? rej(new Error("timeout")) : setTimeout(tick, 4); tick(); });
        const turns = () => document.querySelectorAll('article[aria-label^="Lượt "]').length;
        const out = [];
        for (let i = 0; i < 5; i++) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "2", ctrlKey: true }));
          await until(() => turns() === 0);
          await new Promise((r) => setTimeout(r, 400));
          const t = performance.now();
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", ctrlKey: true }));
          await until(() => turns() >= 30 && document.body.textContent.includes("#999"));
          // Next painted frame; a window that stopped painting shows up as a slow run (1 s), not a hang.
          await new Promise((r) => { let done = false; const fin = () => { if (!done) { done = true; r(); } }; requestAnimationFrame(() => requestAnimationFrame(fin)); setTimeout(fin, 1000); });
          out.push(Math.round(performance.now() - t));
        }
        // Scrolling to the top loads the next 30 turns above.
        const first = turns();
        const area = document.querySelector('article[aria-label^="Lượt "]').closest(".scroll-area");
        area.scrollTop = 0;
        area.dispatchEvent(new Event("scroll"));
        await until(() => turns() >= first + 30);
        return { out, first, more: turns() };
      })()`, 120_000);
      const sorted = [...runs.out].sort((a, b) => a - b);
      const median = sorted[2]!;
      assert(median <= 500, `median ${median} ms (${runs.out.join(", ")})`);
      assert(runs.first === 30 && runs.more === 60, `shown ${runs.first} then ${runs.more}`);
      return { runs: runs.out, median, storedTurns: 1000, shownTurns: runs.first, afterScrollUp: runs.more };
    } finally {
      store.deleteJobs(ids);
      fs.rmSync(pic, { force: true });
      (svc as unknown as { publish(): void }).publish();
      await wait(800);
    }
  });

  // Plain sign-in mode (the Youtube Content Clearer way): no control connection while a person signs in.
  let plainOk = false;
  await step("plain Chrome for sign-in: no control connection, still only through the proxy", async () => {
    const p = await svc.createProfile({
      name: "Kiểm thử E",
      avatar: 4,
      note: "self-test plain",
      proxy: { mode: "set", raw: `http://${user}:${pass}@127.0.0.1:${upPort}` },
      network: { timezone: { mode: "proxy", value: null }, language: { mode: "fixed", value: "ja-JP" } },
    });
    E = p.id;
    const before = seen.ok;
    await svc.startChrome(E, { mode: "plain", url: "https://www.google.com/" });
    const v = prof(E);
    assert(v?.chrome.state === "running" && v.chrome.mode === "plain", `state ${v?.chrome.state}/${v?.chrome.mode}`);
    const pid = svc.debugPid(E);
    assert(pid, "no pid");
    const cmd = await commandLine(pid);
    if (cmd) {
      assert(!cmd.includes("--remote-debugging"), "plain Chrome has a debugging switch");
      assert(cmd.includes(`--proxy-server=http://127.0.0.1:${svc.debugForwarderPort(E)}`), "plain Chrome is not on the loopback forwarder");
      assert(cmd.includes("--lang=ja"), "plain Chrome lost the profile language");
      assert(cmd.includes(`--user-data-dir=${path.join(dataDir, "profiles", E)}`), "wrong user-data-dir");
    }
    // Pages load only through the authenticated upstream.
    const through = await waitFor(() => (seen.ok > before + 2 ? seen.ok - before : 0), 20_000);
    assert(through, "no traffic reached the upstream proxy");
    let refused = "";
    try {
      await svc.openUrl(E, "https://example.com/", { newTab: true });
    } catch (e) {
      refused = e instanceof StudioError ? e.code : "other";
    }
    assert(refused === "plain", `app-side control was not refused (${refused})`);
    assert(svc.getFrame(E) === null, "a live frame exists for a plain Chrome");
    const applied = v.network.applied;
    const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
    assert(applied?.machineClock === true && applied.timezone === machine, `clock not reported as the machine's (${applied?.timezone})`);
    plainOk = true;
    return { cmdChecked: !!cmd, upstreamRequests: through, machineClock: applied.timezone, wantedTimezone: applied.wantedTimezone ?? null, languages: applied.languages };
  });

  if (plainOk) {
    await step("plain Chrome window can be brought to the front", async () => {
      await svc.focusChrome(E);
      return { ok: true };
    });

    await step("closing the plain Chrome saves its cookies and the app reads the session from disk", async () => {
      await wait(4000); // let google.com set its cookies
      const pid = svc.debugPid(E);
      const s = Date.now();
      await svc.stopChrome(E);
      assert(prof(E)?.chrome.state === "stopped", `state ${prof(E)?.chrome.state}`);
      assert(svc.debugForwarderPort(E) === null, "forwarder still open after the plain Chrome closed");
      const checked = await waitFor(() => (prof(E)?.session.checkedAt ? prof(E)!.session : null), 10_000);
      assert(checked, "session was not read after closing");
      let names: { domain: string; name: string }[] | null = null;
      for (let i = 0; i < 10 && !names?.length; i++) {
        names = await svc.debugCookieNames(E).catch(() => null);
        if (!names?.length) await wait(500);
      }
      const google = (names ?? []).filter((c) => c.domain.endsWith("google.com"));
      assert(google.length > 0, `no google.com cookie on disk after a graceful close (${names?.length ?? "unreadable"})`);
      assert(checked.state !== "signed_in", "a profile that never signed in was reported as signed in");
      const gone = pid ? !(await commandLine(pid)).includes("--user-data-dir") : true;
      return { closeMs: Date.now() - s, session: checked.state, googleCookies: google.map((c) => c.name).slice(0, 8), processGone: gone };
    });

    await step("after sign-in the profile reopens normally with the proxy's clock", async () => {
      await svc.startChrome(E, { url: "https://example.com/" });
      const v = prof(E);
      assert(v?.chrome.state === "running" && v.chrome.mode === "control", `state ${v?.chrome.state}/${v?.chrome.mode}`);
      const want = v.network.applied?.timezone;
      assert(want, "no time zone applied after reopening");
      // Compare in the page's own ICU (Chrome canonicalises Asia/Ho_Chi_Minh → Asia/Saigon).
      const probe = `JSON.stringify([Intl.DateTimeFormat().resolvedOptions().timeZone, new Intl.DateTimeFormat("en-US", { timeZone: ${JSON.stringify(want)} }).resolvedOptions().timeZone])`;
      let pair: [string, string] | null = null;
      for (let i = 0; i < 20 && !(pair && pair[0] === pair[1]); i++) {
        const raw = await svc.debugEvaluate(E, probe).catch(() => null);
        pair = typeof raw === "string" ? (JSON.parse(raw) as [string, string]) : null;
        await wait(250);
      }
      assert(pair && pair[0] === pair[1], `controlled Chrome clock ${pair?.[0]} ≠ ${want}`);
      const tz = pair[0];
      await svc.stopChrome(E);
      return { timezone: tz };
    });
  }

  await step("chờ nhẹ: real Chrome hands over its wire headers, rests, and the job keeps the proxy route until it lets go (AC-DHT-05/06/12)", async () => {
    if (prof(A)?.chrome.state !== "running") await svc.startChrome(A, { url: "https://example.com/" });
    // 1. The page's own POST with the headers Chrome really sent (ExtraInfo: cookies included), in memory only.
    const tab = await (svc as unknown as { workTab(id: string): Promise<import("./chrome/tab").TabControl> }).workTab(A);
    let captured: import("./chrome/tab").SentRequest | null = null;
    try {
      await tab.navigate("https://example.com/");
      await tab.enableNetwork();
      const off = tab.onRequestSent(
        (u) => u.startsWith("https://example.com/?fs-light"),
        (r) => {
          captured ??= r;
        },
      );
      await tab.evaluate(`(async () => { document.cookie = "fslight=1; path=/"; try { await fetch("/?fs-light", { method: "POST", body: "x=1", credentials: "include" }); } catch {} return true; })()`);
      await waitFor(() => captured, 8000);
      off();
    } finally {
      tab.dispose();
    }
    const got = captured as import("./chrome/tab").SentRequest | null;
    assert(got && got.body === "x=1", "page POST not captured");
    assert(/fslight=1/.test(got.headers["cookie"] ?? ""), "wire cookie header (ExtraInfo) missing");
    // 2. The job's lease, then Chrome rests (may wait out the one-minute "recently used in the live view" rule).
    const lease = svc.leaseNetwork(A);
    assert(lease && lease.route.kind === "proxied" && lease.port, "no proxied lease for a running proxied profile");
    // A window on the screen (tiling brought it out) is never closed under the person's hands.
    let outRefused: boolean | null = null;
    if (!prof(A)?.chrome.parked) {
      outRefused = !(await svc.restChrome(A));
      assert(outRefused, "rested a Chrome window that is on the screen");
      await svc.parkChrome(A);
    }
    let rested = false;
    for (let i = 0; i < 14 && !(rested = await svc.restChrome(A)); i++) await wait(5000);
    assert(rested, "Chrome was not allowed to rest");
    await waitFor(() => prof(A)?.chrome.state === "stopped" && prof(A), 15_000);
    assert(prof(A)?.chrome.resting === true, "profile not shown as resting");
    // 3. Chrome is gone, the route is not: a tunnel through the kept forwarder still reaches the upstream proxy.
    const before = seen.ok;
    const t = await openTunnel(lease!.port!, "example.com", 15_000);
    t.socket.destroy();
    assert(seen.ok > before, "upstream did not see the kept route");
    // 4. The job lets go: the forwarder closes (no route left behind).
    lease!.release();
    await wait(300);
    const closed = await openTunnel(lease!.port!, "example.com", 5000).then(
      (x: { socket: net.Socket }) => (x.socket.destroy(), false),
      () => true,
    );
    assert(closed, "forwarder still open after the last lease");
    assert(prof(A)?.chrome.resting === false, "resting not cleared");
    await svc.startChrome(A, { url: "https://example.com/" });
    return { capturedHeaders: Object.keys(got.headers).length, keptRouteMs: t.ms, onScreenRefused: outRefused };
  });

  await step("fail closed when the upstream proxy dies (also the light wait's HTTP/2 status read, AC-DHT-06)", async () => {
    await upstream.close(true);
    upstreamOpen = false;
    const r = await svc.checkProxy({ profileId: A });
    assert(!r.ok, "traffic still went out after the upstream proxy stopped");
    // A job watching Flow over HTTP/2 through this profile's lease gets no answer — never a direct request.
    const lease = svc.leaseNetwork(A);
    assert(lease && lease.route.kind === "proxied", "no proxied lease for the running profile");
    const before = seen.ok;
    const body = new URLSearchParams({ "f.req": JSON.stringify([[["jwpduf", JSON.stringify([["11111111-0000-4000-8000-000000000001"]]), null, "generic"]]]), at: "selftest" }).toString();
    const ans = await readH2({ url: "https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=jwpduf&source-path=%2Fproject", body, headers: { "user-agent": "selftest" } }, lease!.route, AbortSignal.timeout(20_000));
    lease!.release();
    assert(ans.code === 0 && ans.via === "none", `status read answered with the upstream proxy dead (${ans.code}/${ans.via})`);
    assert(seen.ok === before, "a tunnel went through although the upstream proxy is dead");
    return { error: r.error, lightRead: ans.via };
  });

  await step("close Chrome from the app", async () => {
    const s = Date.now();
    await svc.stopChrome(A);
    const p = prof(A);
    assert(p?.chrome.state === "stopped", `state ${p?.chrome.state}`);
    return { ms: Date.now() - s };
  });

  await step("dead proxy never opens Chrome", async () => {
    const p = await svc.createProfile({
      name: "Kiểm thử B",
      avatar: 2,
      note: "",
      proxy: { mode: "set", raw: "127.0.0.1:9" },
    });
    B = p.id;
    let code = "";
    try {
      await svc.startChrome(B, { url: "https://example.com/" });
    } catch (e) {
      code = e instanceof StudioError ? e.code : "other";
    }
    assert(code === "proxy", `expected proxy error, got "${code}"`);
    assert(prof(B)?.chrome.state === "error", "state is not error");
    assert(svc.debugPid(B) === null, "a Chrome process exists");
    return { error: prof(B)?.chrome.error };
  });

  await step("closing the Chrome window is detected", async () => {
    const p = await svc.createProfile({
      name: "Kiểm thử C",
      avatar: 3,
      note: "",
      proxy: { mode: "none" },
      network: {
        timezone: { mode: "fixed", value: "Asia/Tokyo" },
        language: { mode: "fixed", value: "ja-JP" },
      },
    });
    C = p.id;
    await svc.startChrome(C, { url: "https://example.com/" });
    const pid = svc.debugPid(C);
    assert(pid, "no pid");
    // A fixed choice applies without a proxy too.
    let tz: unknown = null;
    for (let i = 0; i < 20 && tz !== "Asia/Tokyo"; i++) {
      tz = await svc.debugEvaluate(C, "Intl.DateTimeFormat().resolvedOptions().timeZone");
      await wait(250);
    }
    assert(tz === "Asia/Tokyo", `fixed time zone not applied (${String(tz)})`);
    // …and so does a fixed language: web languages and Chrome's display language (Intl locale) both Japanese.
    const lang = JSON.parse(
      String(
        await svc.debugEvaluate(
          C,
          "JSON.stringify([navigator.languages[0], Intl.DateTimeFormat().resolvedOptions().locale])",
        ),
      ),
    ) as string[];
    assert(
      lang[0] === "ja-JP" && lang[1]?.startsWith("ja"),
      `fixed language not applied (${lang.join(" / ")})`,
    );
    const cmd = await commandLine(pid);
    if (cmd) assert(!cmd.includes("--proxy-server"), "no-proxy profile got a proxy switch");
    await wait(1500);
    const s = Date.now();
    await closeGracefully(pid);
    const done = await waitFor(() => {
      const st = prof(C)?.chrome.state;
      return st === "stopped" || st === "error" ? st : null;
    }, 10_000);
    assert(done, "app did not notice Chrome closing within 10 s");
    return { state: done, ms: Date.now() - s };
  });

  if (o.realProxyFile) {
    // Optional: one real proxy (file read once, then deleted; never written to the report).
    let lines: string[] = [];
    try {
      lines = fs
        .readFileSync(o.realProxyFile, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 20);
    } finally {
      fs.rmSync(o.realProxyFile, { force: true });
    }
    for (const [n, line] of lines.entries()) {
      let D = "";
      await step(
        `real proxy ${n + 1}/${lines.length}: exit IP, time zone and language in the page`,
        async () => {
          const p = await svc.createProfile({
            name: "Kiểm thử proxy thật",
            avatar: 4,
            note: "",
            proxy: { mode: "set", raw: line },
          });
          D = p.id;
          await svc.startChrome(D, { url: "https://api.ipify.org/" });
          let ip: unknown = "";
          for (let i = 0; i < 60 && !/^[\d.:a-f]+$/i.test(String(ip)); i++) {
            ip = await svc.debugEvaluate(D, "document.body ? document.body.innerText.trim() : ''");
            await wait(250);
          }
          const check = prof(D)?.proxy?.lastCheck;
          const applied = prof(D)?.network.applied;
          assert(check?.ok && check.ip, "pre-flight check failed");
          assert(String(ip) === check.ip, `page IP ${String(ip)} ≠ checked exit ${check.ip}`);
          assert(applied?.timezone, "no time zone applied");
          const page = JSON.parse(
            String(
              await svc.debugEvaluate(
                D,
                `JSON.stringify({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone, expected: new Intl.DateTimeFormat("en-US", { timeZone: ${JSON.stringify(applied.timezone)} }).resolvedOptions().timeZone, locale: Intl.DateTimeFormat().resolvedOptions().locale, languages: navigator.languages, clock: new Date().toString() })`,
              ),
            ),
          ) as { tz: string; expected: string; locale: string; languages: string[]; clock: string };
          assert(page.tz === page.expected, `page time zone ${page.tz} ≠ ${applied.timezone}`);
          if (applied.languages?.[0])
            assert(
              page.languages[0] === applied.languages[0],
              `languages ${page.languages.join(",")} ≠ ${applied.languages.join(",")}`,
            );
          await svc.stopChrome(D);
          return {
            country: check.countryCode,
            city: check.city,
            ipMatchesCheck: true,
            applied: { timezone: applied.timezone, languages: applied.languages },
            page: {
              tz: page.tz,
              locale: page.locale,
              languages: page.languages,
              clock: page.clock.slice(16),
            },
          };
        },
      );
      if (D) await svc.stopChrome(D).catch(() => {});
      if (D) await svc.deleteProfile(D).catch(() => {});
    }
  }

  await step("local API + MCP: 127.0.0.1 only, Origin/Host guards, key shown once, 14 MCP tools (AC-API-01…04, AC-MCP-01)", async () => {
    const port = await freePort();
    const view = await svc.api.setServer({ enabled: true, port });
    assert(view.listening && view.enabled, "server did not start");
    const bound = await listeners(port);
    if (process.platform === "win32" || process.platform === "darwin") assert(bound.length > 0 && bound.every((a) => a.startsWith("127.0.0.1:")), `listening on ${bound.join(", ") || "nothing"}`);
    // A busy port: the switch goes back off with a clear message, then the free port works again.
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", () => r()));
    const busy = (blocker.address() as net.AddressInfo).port;
    const err = await svc.api.setServer({ enabled: true, port: busy }).then(() => null, (e: unknown) => e);
    await new Promise<void>((r) => blocker.close(() => r()));
    assert(err instanceof StudioError && err.code === "busy" && err.message.includes(String(busy)), `busy port answer: ${String(err)}`);
    assert(!svc.api.view().enabled && !svc.api.view().listening, "busy port left the switch on");
    await svc.api.setServer({ enabled: true, port });
    const { key, view: kv } = svc.api.createKey({ name: "self-test", scopes: ["read", "generate"], dailyCap: 50 });
    assert(/^fsk_[0-9A-Za-z]{32}$/.test(key), "key shape");
    const rec = (svc as unknown as { deps: { store: Store } }).deps.store.getApiKey(kv.id);
    assert(rec && rec.sha256 !== key && /^[0-9a-f]{64}$/.test(rec.sha256), "key is not stored as a SHA-256 hash");
    const auth = { authorization: `Bearer ${key}` };
    const ok = await rawCall(port, "GET", "/v1/status", auth);
    assert(ok.status === 200 && typeof ok.json?.queue?.queued === "number", `status ${ok.status}`);
    const origin = await rawCall(port, "GET", "/v1/status", { ...auth, origin: "https://example.com" });
    assert(origin.status === 403, `Origin → ${origin.status}`);
    const host = await rawCall(port, "GET", "/v1/status", { ...auth, host: `evil.example:${port}` });
    assert(host.status === 421, `foreign Host → ${host.status}`);
    const none = await rawCall(port, "GET", "/v1/status", {});
    assert(none.status === 401, `no key → ${none.status}`);
    const mcpHeaders = { ...auth, accept: "application/json, text/event-stream" };
    const init = await rawCall(port, "POST", "/mcp", mcpHeaders, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "self-test", version: "1" } } });
    assert(init.status === 200 && init.json?.result?.serverInfo?.name === "flow-studio", `MCP initialize ${init.status}`);
    const tools = await rawCall(port, "POST", "/mcp", mcpHeaders, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const names = ((tools.json?.result?.tools ?? []) as { name: string }[]).map((t) => t.name);
    assert(names.join() === MCP_TOOLS.map(([n]) => n).join(), `MCP tools: ${names.join(",")}`);
    // MCP file_path: a picture outside the app's folders is taken; one inside (any letter case, 8.3 names,
    // or reached through a junction that lives outside) is refused.
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const outsidePng = path.join(os.tmpdir(), `fs-selftest-ref-${randomUUID().slice(0, 8)}.png`);
    const insidePng = path.join(dataDir, "ref-inside.png");
    const junction = path.join(os.tmpdir(), `fs-selftest-junction-${randomUUID().slice(0, 8)}`);
    fs.writeFileSync(outsidePng, png);
    fs.writeFileSync(insidePng, png);
    const upload = (file: string) => rawCall(port, "POST", "/mcp", mcpHeaders, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "flow_upload_reference", arguments: { file_path: file } } });
    try {
      const took = (await upload(outsidePng)).json?.result?.structuredContent;
      assert(took?.kind === "image" && typeof took.ref === "string", `outside file: ${JSON.stringify(took)}`);
      const variants: [string, string][] = [[insidePng, "as is"]];
      if (fs.existsSync(insidePng.toUpperCase())) variants.push([insidePng.toUpperCase(), "upper case"]);
      if (process.platform === "win32") {
        fs.symlinkSync(dataDir, junction, "junction"); // junctions need no admin rights, unlike symlinks
        variants.push([path.join(junction, "ref-inside.png"), "through a junction"]);
      } else if (process.platform === "darwin") {
        fs.symlinkSync(dataDir, junction, "dir");
        variants.push([path.join(junction, "ref-inside.png"), "through a symlink"]);
      }
      for (const [variant, label] of variants) {
        const refused = (await upload(variant)).json?.result?.structuredContent;
        assert(refused?.code === "forbidden_path", `inside file (${label}): ${JSON.stringify(refused)}`);
      }
    } finally {
      fs.rmSync(outsidePng, { force: true });
      fs.rmSync(insidePng, { force: true });
      // Remove the link only, never the folder it points to (no recursive delete here).
      if (fs.existsSync(junction)) {
        try {
          fs.unlinkSync(junction);
        } catch {
          fs.rmdirSync(junction);
        }
      }
    }
    // The full key never lands in the app's files (database, WAL, logs).
    const leaks: string[] = [];
    const locked: string[] = [];
    let scanned = 0;
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) {
          if (e.name !== "profiles") walk(f);
          continue;
        }
        let bytes: Buffer;
        try {
          if (fs.statSync(f).size > 64 * 1024 * 1024) continue;
          bytes = fs.readFileSync(f);
        } catch {
          locked.push(path.relative(dataDir, f)); // Windows: a file another process holds without read sharing
          continue;
        }
        scanned++;
        if (bytes.includes(key)) leaks.push(path.relative(dataDir, f));
      }
    };
    walk(dataDir);
    assert(leaks.length === 0, `key found in ${leaks.join(", ")}`);
    assert(!locked.some((f) => /flow-studio\.db|main\.log/.test(f)), `could not read ${locked.join(", ")}`);
    svc.api.revokeKey(kv.id);
    const revoked = await rawCall(port, "GET", "/v1/status", auth);
    assert(revoked.status === 401, `revoked key → ${revoked.status}`);
    await svc.api.setServer({ enabled: false, port });
    const closed = await rawCall(port, "GET", "/v1/health", {}).then(() => "open", () => "closed");
    assert(closed === "closed", "port still open after switching off");
    return { port, bound, busyMessage: err.message, tools: names.length, audit: svc.api.audit().length, scanned, locked };
  });

  await step("remote access: pinned cloudflared opens a quick tunnel, the Internet reaches only remote keys, the child dies with the switch (docs/build-2.3 AC-RMT-02/04/07/12)", async () => {
    const port = await freePort();
    await svc.api.setServer({ enabled: true, port });
    const t1 = Date.now();
    await svc.api.setRemote({ mode: "quick" });
    const online = await waitFor(
      () => {
        const r = svc.api.view().remote;
        if (r.state === "error") throw new Error(`tunnel error: ${r.error}`);
        return r.state === "online" ? r : null;
      },
      180_000,
      500,
    );
    assert(online, `quick tunnel not online: ${JSON.stringify(svc.api.view().remote)}`);
    const base = online.url!;
    const onlineSec = Math.round((Date.now() - t1) / 1000);
    const exe = svc.api.tunnel.exePath!;
    const binary = tunnelBinaryFor(process.platform, process.arch);
    assert(fs.existsSync(exe) && (await sha256File(exe)) === (binary?.executable ?? binary)?.sha256, "cloudflared on disk is not the pinned build");
    const pid = svc.api.tunnel.childPid();
    assert(pid && (await commandLine(pid)).includes("--no-autoupdate"), "tunnel child not found or autoupdate not disabled");
    const get = async (p: string, headers: Record<string, string> = {}) => {
      for (let i = 0; ; i++) {
        // Same public path as the app's own check: Cloudflare's resolvers, never the machine's cached "not found".
        const r = await publicFetch(base + p, { headers, signal: AbortSignal.timeout(20_000) }).catch((e: unknown) => (i < 5 ? null : Promise.reject(e)));
        if (r && (r.status !== 530 || i >= 5)) return r;
        await new Promise((res) => setTimeout(res, 2000));
      }
    };
    const health = await get("/v1/health");
    const hj = (await health.json()) as { instance?: string };
    assert(health.status === 200 && hj.instance === svc.api.instanceId, `public health ${health.status}`);
    const { key, view: kv } = svc.api.createKey({ name: "self-test remote", scopes: ["read"], dailyCap: 0 });
    const auth = { authorization: `Bearer ${key}` };
    const local = await get("/v1/status", auth);
    assert(local.status === 403 && ((await local.json()) as { code?: string }).code === "remote_not_allowed", `local-only key through the Internet → ${local.status}`);
    svc.api.setKeyRemote(kv.id, true);
    const ok = await get("/v1/status", auth);
    assert(ok.status === 200, `remote key → ${ok.status}`);
    const meta = await get("/.well-known/oauth-authorization-server");
    assert(meta.status === 200 && ((await meta.json()) as { issuer?: string }).issuer === base, "OAuth metadata through the Internet");
    // A crash leftover is recognised by PID + executable path (PowerShell on Windows) and stopped.
    const pidFile = path.join(path.dirname(exe), "tunnel.pid");
    const kept = fs.readFileSync(pidFile, "utf8");
    const orphan = await svc.api.tunnel.cleanupOrphan();
    assert(orphan === "killed", `leftover cleanup → ${orphan}`);
    assert(await waitFor(async () => !(await commandLine(pid)).includes("cloudflared") || null, 10_000), "leftover not stopped");
    fs.writeFileSync(pidFile, kept);
    assert((await svc.api.tunnel.cleanupOrphan()) === "none", "a dead PID must be left alone");
    // The app restarts its tunnel by itself after the loss; then switching off ends it.
    assert(await waitFor(() => (svc.api.view().remote.state === "online" ? true : null), 180_000, 500), `tunnel not back online after the loss: ${JSON.stringify(svc.api.view().remote)}`);
    const pid2 = svc.api.tunnel.childPid();
    await svc.api.setRemote({ mode: "off" });
    assert(svc.api.view().remote.state === "off" && svc.api.ingressPort === null, "remote access did not turn off");
    assert(!pid2 || !(await commandLine(pid2)).includes("cloudflared"), "tunnel child still running after Off");
    svc.api.revokeKey(kv.id);
    await svc.api.setServer({ enabled: false, port });
    return { onlineSec, host: new URL(base).host.replace(/^[^.]+/, "•••"), restartedSec: Math.round((Date.now() - t1) / 1000) };
  });

  await logoSteps(A);

  await step("delete profiles removes their data", async () => {
    if (E && prof(E)?.chrome.state === "running") await svc.stopChrome(E).catch(() => {});
    const dirs = [A, B, C, E].filter(Boolean).map((id) => path.join(dataDir, "profiles", id));
    for (const id of [A, B, C, E].filter(Boolean)) await svc.deleteProfile(id);
    assert(snap().profiles.length === 0, "profiles remain");
    const left = dirs.filter((d) => fs.existsSync(d));
    assert(left.length === 0, `${left.length} profile folders remain`);
    return { removed: dirs.length };
  });

  if (upstreamOpen) await upstream.close(true).catch(() => {});
  const failed = steps.filter((s) => !s.ok).length;
  const report = {
    app: "Flow Studio",
    version: env.version,
    startedAt: new Date(t0).toISOString(),
    durationMs: Date.now() - t0,
    passed: steps.length - failed,
    failed,
    steps,
  };
  fs.writeFileSync(path.join(reportDir, "report.json"), JSON.stringify(report, null, 2));
  const final: Snapshot = snap();
  log("info", "self-test finished", {
    passed: report.passed,
    failed,
    profiles: final.profiles.length,
  });
  return failed === 0 ? 0 : 1;
}
