/**
 * 「ChatGPT 订阅」(docs/24): requests paid by the user's own ChatGPT plan, through OpenAI's Sign in with
 * ChatGPT for open-source and locally hosted apps (developers.openai.com/siwc/token-sharing-open-source).
 * Personal local builds only: the Store build does not offer it (apps/desktop main.ts).
 *
 * - Sign-in: a public OAuth client (PKCE, no secret). The first sign-in registers a client for this user
 *   (client_id=dynamic_agent_client); later ones reuse the issued oaiapp_… id. Callback on 127.0.0.1.
 * - Tokens: the refresh token (30 days, rotated on every refresh) lives in the OS credential store as the
 *   provider's key; the access token (1 hour) only in memory. Refreshes for one provider never overlap.
 * - Requests: POST https://api.openai.com/v1/responses with the access token, stream and store:false
 *   (api.ts drops the fields the route rejects when Client.plan is set).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { osVault, type Vault } from "./auth.ts";
import { STUDIO_HOME } from "./context.ts";

export const CHATGPT_PRESET = "chatgpt";
export const CHATGPT_BASE = "https://api.openai.com/v1";
export const CHATGPT_AGENT_NAME = "Tokenly Studio";
const ISSUER = "https://auth.openai.com";
const AUTHORIZE = ISSUER + "/api/accounts/authorize";
const TOKEN = ISSUER + "/api/accounts/oauth/token";
const DISCOVERY = ISSUER + "/.well-known/openid-configuration";
const DYNAMIC = "dynamic_agent_client";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
const PORT = 1455;
const CALLBACK = "/auth/callback";

/** The refresh token is gone or refused: sign in again (the message says so). */
export class ChatgptAuthError extends Error {}

export type ChatgptSignIn = { clientId: string; refreshToken: string; accessToken: string; expiresAt: number; email?: string };

const b64url = (b: Buffer) => b.toString("base64url");
const vaultName = (providerId: string) => `provider:${providerId}`;

/** This computer's opaque host id (urn:uuid), chosen once before the first sign-in and kept. */
export function chatgptHostId(): string {
  const file = path.join(STUDIO_HOME(), "chatgpt-host");
  try {
    const s = fs.readFileSync(file, "utf8").trim();
    if (/^urn:uuid:[0-9a-f-]{36}$/.test(s)) return s;
  } catch {}
  const id = `urn:uuid:${crypto.randomUUID()}`;
  fs.mkdirSync(STUDIO_HOME(), { recursive: true });
  fs.writeFileSync(file, id);
  return id;
}

function form(o: Record<string, string>) {
  return { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: new URLSearchParams(o).toString() };
}

async function tokenCall(f: typeof fetch, params: Record<string, string>) {
  const r = await f(TOKEN, { ...form(params), signal: AbortSignal.timeout(30_000) });
  const text = await r.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text);
  } catch {}
  if (!r.ok) {
    const code = String(j.error ?? "");
    const desc = String(j.error_description ?? (j.error as { message?: string } | undefined)?.message ?? text.slice(0, 200));
    if (/invalid_grant|invalid_refresh_token|token_expired|refresh_token_(expired|invalidated|reused)/.test(code + " " + desc)) throw new ChatgptAuthError("ChatGPT 登录已失效，请在「服务商」里重新登录");
    if (code === "invalid_client") throw new Error(`ChatGPT 登录配置有误（invalid_client）：${desc}`);
    throw new Error(`ChatGPT 登录失败：${r.status} ${code} ${desc}`.trim());
  }
  return j;
}

/** The claims of a JWT (the ID token came straight from the token endpoint over TLS). */
function claims(jwt: string): Record<string, unknown> {
  try {
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Opens OpenAI's sign-in page in the browser and waits (up to 5 minutes) for the callback on 127.0.0.1.
 * `clientId`: the one issued at an earlier sign-in (shows only the account picker); absent = register.
 */
export async function chatgptSignIn(o: { open: (url: string) => void; clientId?: string; signal?: AbortSignal; fetch?: typeof fetch; port?: number; timeoutMs?: number }): Promise<ChatgptSignIn> {
  const f = o.fetch ?? fetch;
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  const nonce = b64url(crypto.randomBytes(16));

  let done!: (v: { code: string; clientId?: string }) => void;
  let fail!: (e: Error) => void;
  const result = new Promise<{ code: string; clientId?: string }>((res, rej) => ((done = res), (fail = rej)));
  const page = (title: string, body: string) =>
    `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;padding:48px;text-align:center"><h2>${title}</h2><p>${body}</p></body>`;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname !== CALLBACK) {
      res.writeHead(404).end();
      return;
    }
    const q = u.searchParams;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (q.get("state") !== state) {
      res.end(page("登录没有完成", "这次回调不是 Tokenly Studio 发起的，请回到 Studio 重新登录。"));
      return fail(new Error("ChatGPT 登录回调的 state 不对，已忽略；请重新登录"));
    }
    const err = q.get("error");
    if (err) {
      res.end(page("登录没有完成", "可以关闭这个页面，回到 Tokenly Studio。"));
      return fail(new Error(err === "access_denied" ? "你取消了 ChatGPT 授权" : `ChatGPT 授权失败：${err} ${q.get("error_description") ?? ""}`.trim()));
    }
    const code = q.get("code");
    if (!code) {
      res.end(page("登录没有完成", "回调里没有授权码，请回到 Studio 重新登录。"));
      return fail(new Error("ChatGPT 登录回调里没有授权码"));
    }
    res.end(page("已登录 ChatGPT", "可以关闭这个页面，回到 Tokenly Studio。"));
    done({ code, clientId: q.get("client_id") ?? undefined });
  });
  const listen = (port: number) =>
    new Promise<number>((res, rej) => {
      server.once("error", rej);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", rej);
        res((server.address() as { port: number }).port);
      });
    });
  // 1455 is the documented example; when it is taken any port works (only the port may vary).
  const port = await listen(o.port ?? PORT).catch(() => listen(0));
  const redirect = `http://127.0.0.1:${port}${CALLBACK}`;
  const timer = setTimeout(() => fail(new Error("等了 5 分钟没有完成 ChatGPT 登录，请重试")), o.timeoutMs ?? 300_000);
  const onAbort = () => fail(new Error("已取消 ChatGPT 登录"));
  o.signal?.addEventListener("abort", onAbort);
  try {
    const p = new URLSearchParams({
      client_id: o.clientId ?? DYNAMIC,
      ...(o.clientId ? {} : { agent_name_hint: CHATGPT_AGENT_NAME }),
      ext_agent_host_id: chatgptHostId(),
      response_type: "code",
      redirect_uri: redirect,
      scope: SCOPES,
      resource: CHATGPT_BASE,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    o.open(`${AUTHORIZE}?${p}`);
    const cb = await result;
    const clientId = cb.clientId || o.clientId;
    if (!clientId || clientId === DYNAMIC) throw new Error("ChatGPT 没有返回客户端 ID，请重新登录");
    const j = await tokenCall(f, { grant_type: "authorization_code", client_id: clientId, code: cb.code, code_verifier: verifier, redirect_uri: redirect, resource: CHATGPT_BASE });
    const c = claims(String(j.id_token ?? ""));
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (String(c.iss ?? "").replace(/\/$/, "") !== ISSUER || !aud.includes(clientId) || c.nonce !== nonce || !(Number(c.exp) * 1000 > Date.now())) throw new Error("ChatGPT 返回的身份令牌校验不通过，请重新登录");
    if (!String(j.scope ?? "").split(/\s+/).includes(PLAN_SCOPE)) throw new Error("没有同意「使用 ChatGPT 订阅额度」，Studio 用不了你的订阅；重新登录时请勾选同意");
    if (!j.refresh_token || !j.access_token) throw new Error("ChatGPT 没有返回令牌，请重新登录");
    return {
      clientId,
      refreshToken: String(j.refresh_token),
      accessToken: String(j.access_token),
      expiresAt: Date.now() + Number(j.expires_in ?? 3600) * 1000,
      ...(typeof c.email === "string" ? { email: c.email } : {}),
    };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
    server.close();
  }
}

/** One refresh: a new access token and the replacement refresh token (the old one stops working). */
export async function chatgptRefresh(clientId: string, refreshToken: string, f: typeof fetch = fetch) {
  const j = await tokenCall(f, { grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, resource: CHATGPT_BASE });
  if (!j.access_token) throw new Error("ChatGPT 刷新令牌没有返回 access token");
  return { accessToken: String(j.access_token), refreshToken: String(j.refresh_token ?? refreshToken), expiresAt: Date.now() + Number(j.expires_in ?? 3600) * 1000 };
}

/** Revokes the refresh token (sign-out). An empty 200 is success, also for a token already dead. */
export async function chatgptRevoke(clientId: string, refreshToken: string, f: typeof fetch = fetch) {
  const d = (await (await f(DISCOVERY, { signal: AbortSignal.timeout(15_000) })).json().catch(() => ({}))) as { revocation_endpoint?: string };
  if (!d.revocation_endpoint) throw new Error("找不到 ChatGPT 的注销地址");
  for (let i = 0; i < 3; i++) {
    const r = await f(d.revocation_endpoint, { ...form({ token: refreshToken, token_type_hint: "refresh_token", client_id: clientId }), signal: AbortSignal.timeout(15_000) }).catch(() => null);
    if (r?.ok) return;
    if (r && r.status < 500) throw new Error(`ChatGPT 注销失败：${r.status}`);
    await new Promise((res) => setTimeout(res, 1000 * 2 ** i));
  }
  throw new Error("ChatGPT 注销失败：连不上");
}

const live = new Map<string, { token: string; exp: number }>();
const pending = new Map<string, Promise<string>>();

/** Remembers a fresh sign-in: the refresh token in the credential store, the access token in memory. */
export function chatgptKeep(providerId: string, s: Pick<ChatgptSignIn, "refreshToken" | "accessToken" | "expiresAt">, v: Vault = osVault) {
  v.set(vaultName(providerId), s.refreshToken);
  live.set(providerId, { token: s.accessToken, exp: s.expiresAt });
}
export function chatgptForget(providerId: string) {
  live.delete(providerId);
}

/**
 * A current access token for the provider: the one in memory while it has more than 2 minutes left,
 * else a refresh (one at a time per provider; the rotated refresh token is stored at once).
 * `force`: refresh even when the one in memory looks valid (after a 401).
 */
export function chatgptToken(providerId: string, clientId: string, v: Vault = osVault, f: typeof fetch = fetch) {
  return async (force = false): Promise<string> => {
    const have = live.get(providerId);
    if (!force && have && have.exp - Date.now() > 120_000) return have.token;
    const running = pending.get(providerId);
    if (running) return running;
    const job = (async () => {
      const rt = v.get(vaultName(providerId));
      if (!rt) throw new ChatgptAuthError("还没有登录 ChatGPT，请在「服务商」里登录");
      const n = await chatgptRefresh(clientId, rt, f);
      chatgptKeep(providerId, n, v);
      return n.accessToken;
    })();
    pending.set(providerId, job);
    try {
      return await job;
    } finally {
      pending.delete(providerId);
    }
  };
}

/** The models this plan may use: GET /models with the token, entries with visibility "list". */
export async function chatgptModels(token: string, f: typeof fetch = fetch): Promise<string[]> {
  return (await chatgptCatalog(token, f)).map((m) => m.id);
}
/** The same list with each model's context window (input tokens), when the plan route says it. */
export async function chatgptCatalog(token: string, f: typeof fetch = fetch): Promise<{ id: string; context?: number }[]> {
  const r = await f(CHATGPT_BASE + "/models", { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
  type Entry = { id?: string; slug?: string; visibility?: string; context_window?: number };
  const j = (await r.json().catch(() => ({}))) as { data?: Entry[]; models?: Entry[]; error?: { message?: string; code?: string }; detail?: string };
  if (!r.ok) throw new Error(planError(r.status, j.error?.code, j.error?.message ?? j.detail ?? ""));
  // The plan route answers { models: [{ slug, visibility, … }] } (seen 2026-12-23), not the API's { data: [{ id }] }.
  const seen = new Map<string, number | undefined>();
  for (const m of j.models ?? j.data ?? []) {
    const id = String(m.slug ?? m.id ?? "");
    if (id && (!m.visibility || m.visibility === "list")) seen.set(id, Number(m.context_window) > 1000 ? Number(m.context_window) : undefined);
  }
  if (!seen.size) throw new Error("ChatGPT 没有返回可用的模型");
  return [...seen].sort(([a], [b]) => a.localeCompare(b)).map(([id, context]) => ({ id, ...(context ? { context } : {}) }));
}

/** What a plan-usage error means for the user (error codes from the SIWC errors-and-recovery page). */
export function planError(status: number, code: string | undefined, msg: string): string {
  switch (code) {
    case "subscription_sharing_usage_limit_exceeded":
      return "ChatGPT 订阅额度已用完（Plus 每 5 小时的额度和 Codex 等应用共用），请稍后再试；用量见 ChatGPT 设置 → Usage";
    case "subscription_sharing_user_not_eligible":
      return "这个 ChatGPT 账号的订阅不能用于其他应用（需要 Go、Plus、Pro 或 Business）";
    case "subscription_sharing_usage_unavailable":
    case "subscription_sharing_user_unavailable":
      return "ChatGPT 订阅额度暂时不可用，请稍后再试";
    case "subscription_sharing_unsupported_capability":
      return `ChatGPT 订阅不支持这个功能：${msg}`;
    case "subscription_sharing_route_not_supported":
      return "ChatGPT 订阅不支持这个接口";
    case "subscription_sharing_invalid_user":
      return "ChatGPT 登录已失效，请在「服务商」里重新登录";
    case "chatpass_v2_scope_not_authorized":
    case "chatpass_v2_invalid_authorization_context":
      return "登录时没有同意使用订阅额度，请在「服务商」里重新登录并同意";
  }
  if (status === 401) return "ChatGPT 登录已失效，请在「服务商」里重新登录";
  if (status === 403 && /region|country|territor/i.test(msg)) return `ChatGPT 订阅在当前网络所在地区不可用：${msg}`;
  if (status === 503) return "ChatGPT 订阅服务暂时不可用，请稍后再试";
  return `ChatGPT 订阅：${status} ${msg}`.trim();
}
