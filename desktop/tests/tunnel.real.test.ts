/**
 * Release evidence (docs/build-2.3 §6): the real pinned cloudflared opens a Quick tunnel through the Internet and
 * a cloud-style client goes through the whole remote door — health echo, key rules, OAuth (DCR + PKCE + consent),
 * MCP over the token, and a signed result link. Opt-in: GFLOW_REAL_TUNNEL=1 (needs Internet; Linux or Windows x64).
 * GFLOW_CLOUDFLARED may point at an already verified copy to skip the download (its hash is still checked).
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { tunnelBinaryFor } from "../src/main/api/tunnel";
import { apiHarness, type Harness } from "./apiHarness";

const REAL = process.env.GFLOW_REAL_TUNNEL === "1";
const hs: Harness[] = [];
afterAll(async () => {
  for (const h of hs.splice(0)) await h.close();
});

async function get(url: string, init: RequestInit = {}, tries = 6): Promise<Response> {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(20_000) });
      // Cloudflare answers 530/1033 for a moment while a fresh tunnel's route settles.
      if (r.status !== 530 || i >= tries) return r;
    } catch (e) {
      if (i >= tries) throw e;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

describe.skipIf(!REAL)("real Quick tunnel through the Internet", () => {
  it("cloud agent flow end to end", { timeout: 240_000 }, async () => {
    const h = await apiHarness();
    hs.push(h);
    await h.profile();
    const bin = tunnelBinaryFor(process.platform, process.arch)!;
    expect(bin).toBeTruthy();
    if (process.env.GFLOW_CLOUDFLARED) {
      fs.mkdirSync(path.join(h.dataDir, "bin"), { recursive: true });
      fs.copyFileSync(process.env.GFLOW_CLOUDFLARED, path.join(h.dataDir, "bin", bin.executable?.file ?? bin.file));
    }
    const t0 = Date.now();
    await h.svc.api.setRemote({ mode: "quick" });
    const end = Date.now() + 120_000;
    while (h.svc.api.view().remote.state !== "online") {
      const r = h.svc.api.view().remote;
      if (r.state === "error") throw new Error(`tunnel error: ${r.error}`);
      if (Date.now() > end) throw new Error(`not online: ${JSON.stringify(r)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const base = h.svc.api.view().remote.url!;
    console.log(`[evidence] online after ${Math.round((Date.now() - t0) / 1000)} s at ${base}`);
    expect(base).toMatch(/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);

    const health = await get(`${base}/v1/health`);
    expect(health.status).toBe(200);
    expect((await health.json()).instance).toBe(h.svc.api.instanceId);

    // Key rules through Cloudflare.
    const k = h.key(["read", "generate"], { dailyCap: 20 });
    const refused = await get(`${base}/v1/status`, { headers: { authorization: `Bearer ${k.key}` } });
    expect(refused.status).toBe(403);
    expect((await refused.json()).code).toBe("remote_not_allowed");
    h.svc.api.setKeyRemote(k.id, true);
    expect((await get(`${base}/v1/status`, { headers: { authorization: `Bearer ${k.key}` } })).status).toBe(200);
    const noKey = await get(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }) });
    expect(noKey.status).toBe(401);
    expect(noKey.headers.get("www-authenticate")).toContain(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`);

    // OAuth like Claude.ai / ChatGPT: discovery → DCR → authorize (consent with the key) → token → MCP.
    const prm = await (await get(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(prm.authorization_servers).toEqual([base]);
    const as = await (await get(`${base}/.well-known/oauth-authorization-server`)).json();
    const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
    const reg = await (await get(as.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Evidence client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) })).json();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, state: "ev", code_challenge: challenge, code_challenge_method: "S256", resource: `${base}/mcp` });
    const page = await get(`${as.authorization_endpoint}?${q}`);
    expect(page.status).toBe(200);
    const consent = /name="consent" value="([^"]+)"/.exec(await page.text())![1]!;
    const approved = await get(as.authorization_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: base }, body: new URLSearchParams({ consent, key: k.key, action: "approve" }).toString() });
    expect(approved.status).toBe(302);
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const tok = await (await get(as.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${base}/mcp` }).toString() })).json();
    expect(tok.token_type).toBe("Bearer");
    const mcp = (method: string, params?: unknown) =>
      get(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }) });
    const init = await (await mcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "evidence", version: "1" } })).json();
    expect(init.result.protocolVersion).toBe("2025-11-25");
    const tools = await (await mcp("tools/list")).json();
    expect(tools.result.tools).toHaveLength(14);
    const st = await (await mcp("tools/call", { name: "flow_status", arguments: {} })).json();
    expect(st.result.isError).toBeUndefined();
    const fp = await (await mcp("tools/call", { name: "flow_upload_reference", arguments: { file_path: "C:\\x.png" } })).json();
    expect(fp.result.structuredContent.code).toBe("remote_file_path");

    // A finished result: the signed link opens through the Internet without a header.
    const { job } = h.doneJob(k.owner, {});
    const got = await (await mcp("tools/call", { name: "flow_get_job", arguments: { job_id: job.id } })).json();
    const link = got.result.structuredContent.outputs[0].downloadUrl as string;
    expect(link.startsWith(`${base}/v1/outputs/`)).toBe(true);
    const file = await get(link);
    expect(file.status).toBe(200);
    expect((await file.arrayBuffer()).byteLength).toBe(4096);

    const audit = h.svc.api.audit();
    expect(audit.some((a) => a.remote && a.transport === "oauth")).toBe(true);
    expect(audit.some((a) => a.remote && a.transport === "mcp" && a.status === 200)).toBe(true);
    console.log(`[evidence] remote calls logged: ${audit.filter((a) => a.remote).length}; ip sample ${audit.find((a) => a.remote)?.ip}`);

    // Turning it off ends the child and the address stops answering for this app.
    const pid = h.svc.api.tunnel.childPid();
    await h.svc.api.setRemote({ mode: "off" });
    expect(h.svc.api.view().remote.state).toBe("off");
    if (pid && process.platform === "linux") expect(fs.existsSync(`/proc/${pid}`)).toBe(false);
  });
});
