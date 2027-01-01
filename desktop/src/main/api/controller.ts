/**
 * The API's owner in the main process: the loopback server (127.0.0.1 only, off by default), the remote
 * ingress listener + Cloudflare tunnel (docs/build-2.3, off by default), keys (shown once, SHA-256 stored),
 * OAuth connections, authentication, scopes, rate limit, signed links, the call log and long-poll wake-ups.
 * Requests go: guard (Origin/Host) → health/openapi/OAuth → signed link or key/token → rate limit → REST or MCP → log.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type http from "node:http";
import path from "node:path";
import { StudioError, type ApiAuditView, type ApiKeyView, type ApiView, type NewApiKey, type Settings } from "../../../../src/studio/api";
import { agentGuideMarkdown } from "../../../../src/studio/domain/agentGuide";
import {
  API_AUDIT_SHOWN,
  API_KEYS_MAX,
  API_MAX_INFLIGHT_PER_KEY,
  API_RATE_PER_MIN,
  checkPort,
  guardRequest,
  keyVisiblePrefix,
  ownerOfKey,
  RateLimiter,
  routeTemplate,
  validateKeyDraft,
  type ApiKeyDraft,
} from "../../../../src/studio/domain/apiRules";
import { localDayStart } from "../../../../src/studio/domain/flow";
import {
  checkRemotePort,
  guardRemote,
  isOAuthPath,
  maskIp,
  parseTunnelToken,
  redirectHost,
  REMOTE_MODES,
  TUNNEL_MSG,
  validateHostname,
  type OAuthGrantView,
  type RemoteInput,
  type RemoteView,
} from "../../../../src/studio/domain/remote";
import type { LogFn, StudioService } from "../service";
import type { ApiKeyRecord, Store } from "../store";
import { LoopbackServer, sendFile, sendJson, sendProblem } from "./http";
import { bearerKey, hashApiKey, newApiKey } from "./keys";
import { decorateLinks, hasLinkQuery, LinkSigner } from "./links";
import { handleMcp } from "./mcp";
import { bearerAccess, bearerChallenge, OAuthServer } from "./oauth";
import { openApiDocument } from "./openapi";
import { ApiOps, type Caller } from "./ops";
import { ApiProblem, toProblem } from "./problem";
import { handleRest } from "./rest";
import { CLOUDFLARED_VERSION, SELFCHECK_HEADER, TunnelManager, tunnelBinaryFor, type TunnelDeps } from "./tunnel";

export interface ApiControllerDeps {
  service: StudioService;
  store: Store;
  now(): number;
  log: LogFn;
  version: string;
  dataDir: string;
  settings(): Settings;
  saveApiSettings(enabled: boolean, port: number): void;
  /** Remote fields only (AC-RMT-01/15); the token never passes through settings. */
  saveRemoteSettings(patch: Partial<Pick<Settings, "remoteMode" | "remoteHostname" | "remotePort">>): void;
  vaultAvailable(): boolean;
  /** Tests: replace the tunnel's process/network pieces. */
  tunnel?: Partial<TunnelDeps>;
}

const TOUCH_EVERY_MS = 30_000;
export const TUNNEL_TOKEN_SECRET = "tunnel-token";
const LINK_SECRET = "link-signing-key";
const CONTENT_RE = /^\/v1\/outputs\/([0-9a-f-]{36})\/content$/;

type Via = "local" | "remote";

export class ApiController {
  readonly ops: ApiOps;
  private readonly server: LoopbackServer;
  /** AC-RMT-06 — the only door the tunnel uses; never the local port. */
  private readonly ingress: LoopbackServer;
  readonly tunnel: TunnelManager;
  readonly oauth: OAuthServer;
  private readonly signer: LinkSigner;
  /** Random per run: the public health check must echo it; probes carrying the token stay out of the log. */
  readonly instanceId = randomUUID();
  private readonly selfCheckToken = randomBytes(18).toString("base64url");
  private readonly limiter = new RateLimiter(API_RATE_PER_MIN);
  /** Requests in flight per key (TECH-03): long-polls and uploads cannot pile up beyond API_MAX_INFLIGHT_PER_KEY. */
  private readonly inflight = new Map<string, number>();
  /** Calls without a valid key share one bucket per source (remote: per caller IP), so guessing keys is slow too. */
  private readonly anonymous = new RateLimiter(API_RATE_PER_MIN);
  private error: string | null = null;
  private remoteError: string | null = null;
  private tokenHint: string | null | undefined = undefined;
  private readonly touched = new Map<string, number>();
  private switching: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: ApiControllerDeps) {
    this.server = new LoopbackServer((req, res) => this.handle(req, res, "local"));
    this.ingress = new LoopbackServer((req, res) => this.handle(req, res, "remote"));
    this.tunnel = new TunnelManager({
      binDir: path.join(d.dataDir, "bin"),
      binary: tunnelBinaryFor(process.platform, process.arch),
      instanceId: this.instanceId,
      selfCheckToken: this.selfCheckToken,
      log: d.log,
      onChange: () => this.changed(),
      ...d.tunnel,
    });
    this.oauth = new OAuthServer({ store: d.store, now: d.now, log: d.log, changed: () => this.changed() });
    this.signer = this.loadSigner();
    this.ops = new ApiOps({
      store: d.store,
      service: d.service,
      now: d.now,
      version: d.version,
      nextChange: (ms, signal) =>
        new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(t);
            d.service.off("changed", done);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const t = setTimeout(done, ms);
          d.service.on("changed", done);
          signal.addEventListener("abort", done);
        }),
    });
  }

  /** AC-RMT-09 — the link-signing key survives restarts in the vault; without a vault it lives for this run only. */
  private loadSigner(): LinkSigner {
    const saved = this.d.store.getSecret(LINK_SECRET);
    if (saved && /^[A-Za-z0-9_-]{43}$/.test(saved)) return new LinkSigner(Buffer.from(saved, "base64url"));
    const fresh = randomBytes(32);
    try {
      if (this.d.vaultAvailable()) this.d.store.putSecret(LINK_SECRET, fresh.toString("base64url"), this.d.now());
    } catch (e) {
      this.d.log("warn", "link signing key kept in memory only", { error: String(e) });
    }
    return new LinkSigner(fresh);
  }

  // ───────────── state for Settings ─────────────

  view(): ApiView {
    const s = this.d.settings();
    return { enabled: s.apiEnabled, port: s.apiPort, listening: this.server.listening, error: this.error, keys: this.keyViews(), remote: this.remoteView(), grants: this.grantViews() };
  }

  private keyViews(): ApiKeyView[] {
    const since = localDayStart(this.d.now());
    return this.d.store
      .listApiKeys()
      .map((k) => {
        const c = this.d.store.ownerCommittedSince(ownerOfKey(k.id), since);
        return { id: k.id, name: k.name, prefix: k.prefix, scopes: k.scopes, dailyCap: k.dailyCap, spentToday: c.submitted + c.queued + c.running, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, revokedAt: k.revokedAt, remote: k.remote };
      })
      .sort((a, b) => Number(a.revokedAt !== null) - Number(b.revokedAt !== null) || b.createdAt - a.createdAt);
  }

  private remoteView(): RemoteView {
    const s = this.d.settings();
    const t = this.tunnel.view();
    if (this.tokenHint === undefined) {
      const tok = this.d.store.hasSecret(TUNNEL_TOKEN_SECRET) ? this.d.store.getSecret(TUNNEL_TOKEN_SECRET) : null;
      const p = tok ? parseTunnelToken(tok) : null;
      this.tokenHint = p && p.ok ? p.tunnelId.slice(0, 8) : null;
    }
    const base = { mode: s.remoteMode, hostname: s.remoteHostname, hasToken: this.d.store.hasSecret(TUNNEL_TOKEN_SECRET), tokenHint: this.tokenHint, port: s.remotePort, vaultAvailable: this.d.vaultAvailable(), tunnelVersion: CLOUDFLARED_VERSION };
    if (s.remoteMode === "off") return { ...base, state: "off", progress: null, url: null, error: null, attempt: 0, since: null };
    if (!this.server.listening) return { ...base, state: "waiting_api", progress: null, url: null, error: s.apiEnabled ? null : TUNNEL_MSG.apiOff, attempt: 0, since: null };
    if (this.remoteError) return { ...base, state: "error", progress: null, url: null, error: this.remoteError, attempt: 0, since: null };
    return { ...base, state: t.state === "off" ? "starting" : t.state, progress: t.progress, url: t.url, error: t.error, attempt: t.attempt, since: t.since };
  }

  private grantViews(): OAuthGrantView[] {
    const names = new Map(this.d.store.listApiKeys().map((k) => [k.id, k.name]));
    return this.d.store.listOAuthGrants(this.d.now()).map(({ grant: g, client }) => ({
      id: g.id,
      clientName: client?.name ?? "Ứng dụng agent",
      redirectHost: redirectHost(g.redirectUri),
      keyId: g.keyId,
      keyName: names.get(g.keyId) ?? "khoá đã xoá",
      scopes: g.scopes,
      createdAt: g.createdAt,
      lastUsedAt: g.lastUsedAt,
      expiresAt: g.refreshExpires,
    }));
  }

  /** On app start with the server enabled: listen; a busy port is shown in Settings (the switch stays on). */
  async restore(): Promise<void> {
    const s = this.d.settings();
    await this.tunnel.cleanupOrphan().catch(() => "none");
    try {
      await this.listen(s.apiPort);
    } catch (e) {
      this.error = busyText(e, s.apiPort);
      this.d.log("warn", "api server not started", { port: s.apiPort, error: this.error });
    }
    await this.applyRemote();
    this.changed();
  }

  /** Settings switch (AC-API-01): binds first, saves after; a busy port turns the switch back off. */
  setServer(input: { enabled: boolean; port: number }): Promise<ApiView> {
    const run = async () => {
      const bad = checkPort(input.port);
      if (bad) throw new StudioError(bad, "invalid", { port: bad });
      const cur = this.d.settings();
      if (input.enabled && input.port === cur.remotePort) throw new StudioError("Cổng API phải khác cổng nhận từ xa", "invalid", { port: "Cổng API phải khác cổng nhận từ xa" });
      if (!input.enabled) {
        await this.server.close();
        this.error = null;
        this.d.saveApiSettings(false, input.port);
        this.d.log("info", "api server off", {});
        await this.applyRemote();
        return this.view();
      }
      if (this.server.listening && this.server.port === input.port && cur.apiEnabled) return this.view();
      await this.server.close();
      try {
        await this.listen(input.port);
      } catch (e) {
        this.error = null;
        this.d.saveApiSettings(false, input.port);
        await this.applyRemote();
        throw new StudioError(busyText(e, input.port), "busy", { port: busyText(e, input.port) });
      }
      this.error = null;
      this.d.saveApiSettings(true, input.port);
      this.d.log("info", "api server on", { port: input.port });
      await this.applyRemote();
      return this.view();
    };
    const p = this.switching.then(run, run);
    this.switching = p.catch(() => {});
    return p;
  }

  /** AC-RMT-01/03/15 — mode, named hostname/token and ingress port; the tunnel follows. */
  setRemote(input: RemoteInput): Promise<ApiView> {
    const run = async () => {
      const cur = this.d.settings();
      if (!REMOTE_MODES.includes(input.mode)) throw new StudioError("Chế độ không hợp lệ", "invalid", { mode: "Chế độ không hợp lệ" });
      const port = input.port ?? cur.remotePort;
      const badPort = checkRemotePort(port, cur.apiPort);
      if (badPort) throw new StudioError(badPort, "invalid", { port: badPort });
      let hostname = cur.remoteHostname;
      if (input.hostname !== undefined) {
        if (input.hostname === null || input.hostname.trim() === "") hostname = null;
        else {
          const h = validateHostname(input.hostname);
          if (!h.ok) throw new StudioError(h.error, "invalid", { hostname: h.error });
          hostname = h.value;
        }
      }
      let token: string | null = null;
      if (input.token !== undefined && input.token.trim() !== "") {
        const t = parseTunnelToken(input.token);
        if (!t.ok) throw new StudioError(t.error, "invalid", { token: t.error });
        if (!this.d.vaultAvailable()) throw new StudioError(TUNNEL_MSG.vault, "vault", { token: TUNNEL_MSG.vault });
        token = t.token;
      }
      if (input.mode === "named") {
        if (!hostname) throw new StudioError("Nhập tên miền công khai (vd flow.example.com)", "invalid", { hostname: "Nhập tên miền công khai (vd flow.example.com)" });
        if (!token && (input.clearToken || !this.d.store.hasSecret(TUNNEL_TOKEN_SECRET))) throw new StudioError("Dán token đường hầm từ Cloudflare", "invalid", { token: "Dán token đường hầm từ Cloudflare" });
      }
      if (token) {
        this.d.store.putSecret(TUNNEL_TOKEN_SECRET, token, this.d.now());
        this.tokenHint = undefined;
      } else if (input.clearToken) {
        this.d.store.deleteSecret(TUNNEL_TOKEN_SECRET);
        this.tokenHint = undefined;
      }
      this.d.saveRemoteSettings({ remoteMode: input.mode, remoteHostname: hostname, remotePort: port });
      this.d.log("info", "remote access settings", { mode: input.mode, hostname: hostname ?? null, port, token: token ? "replaced" : input.clearToken ? "removed" : "kept" });
      await this.applyRemote();
      return this.view();
    };
    const p = this.switching.then(run, run);
    this.switching = p.catch(() => {});
    return p;
  }

  retryRemote(): Promise<ApiView> {
    const run = async () => {
      this.remoteError = null;
      const t = this.tunnel.view();
      if (t.state === "error" || t.state === "retrying") await this.tunnel.retry();
      else await this.applyRemote();
      return this.view();
    };
    const p = this.switching.then(run, run);
    this.switching = p.catch(() => {});
    return p;
  }

  /** Ingress + tunnel follow the settings: on only while the API server listens and a mode is chosen. */
  private async applyRemote(): Promise<void> {
    const s = this.d.settings();
    if (s.remoteMode === "off" || !this.server.listening) {
      this.remoteError = null;
      await this.tunnel.stop();
      await this.ingress.close();
      this.changed();
      return;
    }
    if (!this.ingress.listening || this.ingress.port !== s.remotePort) {
      await this.ingress.close();
      try {
        await this.ingress.listen(s.remotePort);
      } catch (e) {
        this.remoteError = `${TUNNEL_MSG.portBusy} (${s.remotePort})`;
        this.d.log("warn", "remote ingress not started", { port: s.remotePort, error: String((e as NodeJS.ErrnoException)?.code ?? e) });
        await this.tunnel.stop();
        this.changed();
        return;
      }
    }
    this.remoteError = null;
    const token = s.remoteMode === "named" ? this.d.store.getSecret(TUNNEL_TOKEN_SECRET) : null;
    await this.tunnel.start({ mode: s.remoteMode, originPort: s.remotePort, ...(s.remoteMode === "named" ? { hostname: s.remoteHostname ?? undefined, token: token ?? undefined } : {}) });
    this.changed();
  }

  private async listen(port: number) {
    await this.server.listen(port);
  }

  /** Test hook: listen on any free port (0) without touching settings. */
  async listenForTest(port = 0): Promise<number> {
    await this.server.close();
    await this.server.listen(port);
    return this.server.port!;
  }

  /** Test hook: the remote ingress on any free port, answering `hostname` as if the tunnel had verified it. */
  async ingressForTest(hostname: string, port = 0): Promise<number> {
    await this.ingress.close();
    await this.ingress.listen(port);
    this.testHost = hostname;
    return this.ingress.port!;
  }
  private testHost: string | null = null;

  get port(): number | null {
    return this.server.port;
  }

  get ingressPort(): number | null {
    return this.ingress.port;
  }

  async stop(): Promise<void> {
    await this.tunnel.stop().catch(() => {});
    await Promise.all([this.ingress.close(), this.server.close()]);
  }

  /** App quit: never leave cloudflared behind even if the async stop is cut short. */
  killNow() {
    this.tunnel.killNow();
  }

  private changed() {
    // Settings shows the server state and keys through the snapshot.
    this.d.service.refreshSnapshot();
  }

  private publicHost(): string | null {
    return this.testHost ?? this.tunnel.hostname();
  }

  // ───────────── keys ─────────────

  createKey(draft: ApiKeyDraft): NewApiKey {
    const active = this.d.store.listApiKeys().filter((k) => k.revokedAt === null);
    const v = validateKeyDraft(draft, active.map((k) => k.name));
    if (!v.ok) throw new StudioError(Object.values(v.errors)[0] ?? "Thông tin khoá chưa hợp lệ", "invalid", v.errors as Record<string, string>);
    if (active.length >= API_KEYS_MAX) throw new StudioError(`Tối đa ${API_KEYS_MAX} khoá đang dùng — thu hồi bớt khoá cũ`, "invalid");
    const key = newApiKey();
    const rec: ApiKeyRecord = { id: randomUUID(), name: v.value.name, prefix: keyVisiblePrefix(key), sha256: hashApiKey(key), scopes: v.value.scopes, dailyCap: v.value.dailyCap, createdAt: this.d.now(), lastUsedAt: null, revokedAt: null, remote: v.value.remote === true };
    this.d.store.addApiKey(rec);
    this.d.log("info", "api key created", { key: rec.id, scopes: rec.scopes.join(","), dailyCap: rec.dailyCap, remote: rec.remote });
    this.changed();
    return { key, view: this.keyViews().find((k) => k.id === rec.id)! };
  }

  revokeKey(id: string): void {
    const k = this.d.store.getApiKey(id);
    if (!k) throw new StudioError("Không tìm thấy khoá", "not_found");
    if (k.revokedAt === null) {
      this.d.store.revokeApiKey(id, this.d.now());
      this.limiter.forget(id);
      this.d.log("info", "api key revoked", { key: id });
    }
    this.changed();
  }

  /** AC-RMT-07 — takes effect on the key's next call (and its OAuth connections, AC-OAU-06). */
  setKeyRemote(id: string, remote: boolean): void {
    const k = this.d.store.getApiKey(id);
    if (!k) throw new StudioError("Không tìm thấy khoá", "not_found");
    if (k.revokedAt !== null) throw new StudioError("Khoá đã thu hồi", "invalid");
    this.d.store.setApiKeyRemote(id, remote === true);
    this.d.log("info", "api key remote use", { key: id, remote: remote === true });
    this.changed();
  }

  revokeGrant(id: string): void {
    const g = this.d.store.getOAuthGrant(id);
    if (!g) throw new StudioError("Không tìm thấy ứng dụng đã kết nối", "not_found");
    this.d.store.revokeOAuthGrant(id, this.d.now());
    this.d.log("info", "oauth grant revoked", { grant: id });
    this.changed();
  }

  audit(): ApiAuditView[] {
    const names = new Map(this.d.store.listApiKeys().map((k) => [k.id, k.name]));
    return this.d.store.listAudit(API_AUDIT_SHOWN).map((a) => ({ ts: a.ts, keyName: a.keyId ? (names.get(a.keyId) ?? "khoá đã xoá") : null, transport: a.transport, remote: a.remote === true, ip: a.ip ?? null, method: a.method, route: a.route, status: a.status, ms: a.ms }));
  }

  guide(): string {
    const r = this.tunnel.view();
    return agentGuideMarkdown({ port: this.d.settings().apiPort, version: this.d.version, remoteUrl: r.state === "online" ? r.url : null });
  }

  // ───────────── requests ─────────────

  private callerOf(rec: ApiKeyRecord, via: Via): Caller {
    return { keyId: rec.id, owner: ownerOfKey(rec.id), name: rec.name, scopes: rec.scopes, dailyCap: rec.dailyCap, transport: "rest", remote: via === "remote" };
  }

  private touch(id: string) {
    const now = this.d.now();
    if (now - (this.touched.get(id) ?? 0) > TOUCH_EVERY_MS) {
      this.touched.set(id, now);
      this.d.store.touchApiKey(id, now);
    }
  }

  private unauthorized(raw: string | undefined, detail: string, via: Via, base: string, anonKey: string): never {
    const slow = this.anonymous.take(anonKey, this.d.now());
    if (!slow.ok) throw new ApiProblem(429, "rate_limited", "Quá nhiều request", `Thử lại sau ${slow.retryAfterSec} giây.`, undefined, { "retry-after": String(slow.retryAfterSec) });
    // AC-OAU-02 — remote callers learn where to sign in.
    const challenge = via === "remote" ? bearerChallenge(base, raw ? "invalid_token" : undefined) : 'Bearer realm="flow-studio"';
    throw new ApiProblem(401, "unauthorized", "Cần khoá API hợp lệ", detail, undefined, { "www-authenticate": challenge });
  }

  private authenticate(req: http.IncomingMessage, via: Via, base: string, anonKey: string): Caller {
    const raw = req.headers.authorization;
    // OAuth access token (remote only, AC-OAU-06): acts as its key, scopes ≤ the key's.
    const access = via === "remote" ? bearerAccess(raw) : null;
    if (access) {
      const o = this.oauth.resolve(access);
      if (!o) this.unauthorized(raw, "Token hết hạn hoặc đã bị thu hồi — làm mới token hoặc kết nối lại.", via, base, anonKey);
      this.touch(o.key.id);
      return { ...this.callerOf(o.key, via), name: `${o.key.name} · ${o.clientName}`, scopes: o.scopes, grantId: o.grant.id };
    }
    const key = bearerKey(raw);
    const rec = key ? this.d.store.apiKeyByHash(hashApiKey(key)) : null;
    if (!rec || rec.revokedAt !== null) {
      const detail = !raw ? (via === "remote" ? "Gửi header Authorization: Bearer fsk_… hoặc kết nối bằng OAuth." : "Gửi header Authorization: Bearer fsk_…") : rec?.revokedAt ? "Khoá này đã bị thu hồi." : "Khoá không đúng.";
      this.unauthorized(raw, detail, via, base, anonKey);
    }
    if (via === "remote" && !rec.remote) throw new ApiProblem(403, "remote_not_allowed", "Khoá chỉ dùng trên máy", "Khoá này chưa bật “Dùng từ xa” — bật trong Cài đặt → API & agent rồi gọi lại.");
    this.touch(rec.id);
    return this.callerOf(rec, via);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse, via: Via): Promise<void> {
    const t0 = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      /* stays "/" */
    }
    const isMcp = pathname === "/mcp";
    const isOAuth = via === "remote" && isOAuthPath(pathname);
    let route = isMcp ? "/mcp" : routeTemplate(pathname);
    let keyId: string | null = null;
    const cfIp = header(req, "cf-connecting-ip");
    const ip = via === "remote" ? maskIp(cfIp) : null;
    const anonKey = via === "remote" ? `ip:${cfIp ?? "?"}` : "anon";
    const selfCheck = pathname === "/v1/health" && header(req, SELFCHECK_HEADER) === this.selfCheckToken;
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    try {
      let base: string;
      if (via === "local") {
        const port = this.server.port ?? this.d.settings().apiPort;
        const g = guardRequest({ origin: header(req, "origin"), host: header(req, "host") }, port);
        if (g) {
          req.resume();
          throw new ApiProblem(g.status, g.code, g.title, g.detail);
        }
        base = `http://127.0.0.1:${port}`;
      } else {
        const host = this.publicHost();
        const g = guardRemote({ origin: header(req, "origin"), host: header(req, "host") }, host, isOAuth ? "oauth" : "api");
        if (g) {
          req.resume();
          throw new ApiProblem(g.status, g.code, g.title, g.detail);
        }
        base = `https://${host}`;
      }
      const url = new URL(req.url ?? "/", base);
      if (isOAuth) {
        const rl = this.anonymous.take(`oauth:${cfIp ?? "?"}`, this.d.now());
        if (!rl.ok) {
          req.resume();
          throw new ApiProblem(429, "rate_limited", "Quá nhiều request", `Thử lại sau ${rl.retryAfterSec} giây.`, undefined, { "retry-after": String(rl.retryAfterSec) });
        }
        route = await this.oauth.handle(req, res, url, base);
        return;
      }
      if (!isMcp && (pathname === "/v1/health" || pathname === "/v1/openapi.json")) {
        if (method !== "GET") throw new ApiProblem(405, "method_not_allowed", "Sai phương thức", undefined, undefined, { allow: "GET" });
        const port = this.server.port ?? this.d.settings().apiPort;
        sendJson(res, 200, pathname === "/v1/health" ? { ok: true, version: this.d.version, instance: this.instanceId } : openApiDocument({ port, version: this.d.version, remoteBase: via === "remote" ? base : null }));
        return;
      }
      let caller: Caller;
      const content = CONTENT_RE.exec(pathname);
      const signed = !!content && (method === "GET" || method === "HEAD") && hasLinkQuery(url.searchParams);
      if (signed) {
        // AC-RMT-09 — a signed link opens without a header, as its key, while that key may still be used here.
        const v = this.signer.verify(content![1]!, url.searchParams, this.d.now());
        const rec = v.ok ? this.d.store.getApiKey(v.keyId) : null;
        if (!v.ok) throw new ApiProblem(401, "link_invalid", v.reason === "expired" ? "Link tải đã hết hạn" : "Link tải không hợp lệ", "Gọi lại flow_get_job hoặc GET /v1/jobs/{id} để lấy link mới.");
        if (!rec || rec.revokedAt !== null || (via === "remote" && !rec.remote)) throw new ApiProblem(401, "link_invalid", "Khoá của link đã bị thu hồi hoặc tắt dùng từ xa", "Gọi lại bằng khoá đang dùng để lấy link mới.");
        caller = this.callerOf(rec, via);
      } else caller = this.authenticate(req, via, base, anonKey);
      keyId = caller.keyId;
      const rl = this.limiter.take(caller.keyId, this.d.now());
      if (!rl.ok) {
        req.resume();
        throw new ApiProblem(429, "rate_limited", "Quá nhiều request", `Khoá được ${API_RATE_PER_MIN} request mỗi phút; thử lại sau ${rl.retryAfterSec} giây.`, undefined, { "retry-after": String(rl.retryAfterSec) });
      }
      const busy = this.inflight.get(caller.keyId) ?? 0;
      if (busy >= API_MAX_INFLIGHT_PER_KEY) {
        req.resume();
        throw new ApiProblem(429, "too_many_inflight", "Khoá đang có quá nhiều request dở", `Mỗi khoá được ${API_MAX_INFLIGHT_PER_KEY} request cùng lúc (kể cả chờ kết quả); đợi request trước xong.`, undefined, { "retry-after": "2" });
      }
      this.inflight.set(caller.keyId, busy + 1);
      try {
        if (signed) {
          sendFile(req, res, this.ops.outputFile(caller, content![1]!));
          return;
        }
        const uploadDir = path.join(this.d.dataDir, "api-uploads");
        const owner = caller.keyId;
        const decorate = (v: unknown) => decorateLinks(v, (id) => this.signer.link(base, id, owner, this.d.now()));
        if (isMcp) {
          route = "/mcp · " + (await handleMcp({ req, res, caller: { ...caller, transport: "mcp" }, ops: this.ops, signal: abort.signal, version: this.d.version, guide: () => this.guide(), privateDirs: () => [this.d.dataDir, this.d.service.libraryDir()], uploadDir, decorate }));
        } else {
          await handleRest({ req, res, url, caller, ops: this.ops, signal: abort.signal, uploadDir, decorate });
        }
      } finally {
        const n = (this.inflight.get(caller.keyId) ?? 1) - 1;
        if (n > 0) this.inflight.set(caller.keyId, n);
        else this.inflight.delete(caller.keyId);
      }
    } catch (e) {
      const p = toProblem(e);
      if (p.status === 500) this.d.log("error", "api request failed", { route, error: e instanceof Error ? e.stack : String(e) });
      if (!res.headersSent && !abort.signal.aborted) sendProblem(res, p);
      else if (!res.writableEnded) res.destroy();
    } finally {
      if (!selfCheck) {
        try {
          this.d.store.addAudit({ ts: this.d.now(), keyId, transport: isOAuth ? "oauth" : isMcp ? "mcp" : "rest", method, route, status: abort.signal.aborted && !res.headersSent ? 499 : res.statusCode, ms: Date.now() - t0, remote: via === "remote", ip });
        } catch (e) {
          this.d.log("warn", "api audit write failed", { error: String(e) });
        }
      }
    }
  }
}

function header(req: http.IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function busyText(e: unknown, port: number): string {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (code === "EADDRINUSE") return `Cổng ${port} đang bận — chọn cổng khác hoặc tắt ứng dụng đang dùng cổng này`;
  if (code === "EACCES") return process.platform === "darwin"
    ? `Không được phép dùng cổng ${port} — chọn cổng khác`
    : `Windows không cho dùng cổng ${port} — chọn cổng khác`;
  return `Không mở được cổng ${port}`;
}
