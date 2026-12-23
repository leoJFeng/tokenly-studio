// 「ChatGPT 订阅」(docs/24): sign-in, tokens, plan requests, errors, against a fake OpenAI. No spend.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-cgpt-"));
process.env.TOKENLY_HOME = home;
const core = await import("../src/index.ts");
const { chatgptSignIn, chatgptKeep, chatgptModels, chatgptRevoke, providerClient, providerModels, saveProvider, loadProviders, runTurn, CHATGPT_PRESET, CHATGPT_BASE } = core;
type Provider = import("../src/providers.ts").Provider;

function memVault() {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), delete: (k: string) => void m.delete(k), m };
}
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const jwt = (claims: Record<string, unknown>) => `${b64({ alg: "RS256" })}.${b64(claims)}.sig`;
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200 });
const done = (text: string) => [
  { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text }] } },
  { type: "response.completed", response: { usage: { input_tokens: 10, output_tokens: 2, input_tokens_details: { cached_tokens: 0 } } } },
];

/** A fake auth.openai.com + api.openai.com: records every request, answers per the SIWC docs. */
function fakeOpenAI(o: { scope?: string; nonce?: (n: string) => string } = {}) {
  const calls: { url: string; form?: URLSearchParams; body?: Record<string, unknown>; auth?: string }[] = [];
  let issued = 0;
  let nonce = "";
  let rt = "rt-0";
  const state = { responses: [] as (() => Response)[], refreshes: 0 };
  const f = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get("Authorization") ?? undefined;
    const isForm = typeof init?.body === "string" && new Headers(init?.headers).get("Content-Type")?.includes("form");
    const form = isForm ? new URLSearchParams(init!.body as string) : undefined;
    const body = !isForm && typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, form, body, auth });
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      if (form!.get("grant_type") === "authorization_code") {
        rt = "rt-1";
        return json({ access_token: "at-1", refresh_token: rt, expires_in: 3600, scope: o.scope ?? "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct", id_token: jwt({ iss: "https://auth.openai.com", aud: form!.get("client_id"), exp: Date.now() / 1000 + 600, nonce: o.nonce ? o.nonce(nonce) : nonce, email: "me@example.com" }) });
      }
      if (form!.get("refresh_token") !== rt) return json({ error: "invalid_grant", error_description: "refresh_token_reused" }, 400);
      state.refreshes++;
      rt = `rt-${state.refreshes + 1}`;
      return json({ access_token: `at-r${state.refreshes}`, refresh_token: rt, expires_in: 3600 });
    }
    if (url === "https://auth.openai.com/.well-known/openid-configuration") return json({ revocation_endpoint: "https://auth.openai.com/oauth/revoke" });
    if (url === "https://auth.openai.com/oauth/revoke") return new Response("", { status: 200 });
    // The shape the plan route really answers with (2026-12-23): models[].slug, visibility "list" / "hide".
    if (url === CHATGPT_BASE + "/models") return json({ models: [{ slug: "gpt-6.2-sol", visibility: "list", context_window: 400000 }, { slug: "gpt-6.1-terra", visibility: "list" }, { slug: "codex-auto-review", visibility: "hide" }] });
    if (url === CHATGPT_BASE + "/responses") return (state.responses.shift() ?? (() => sse(done("好"))))();
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  /** Plays the browser: checks the authorize URL, then calls the loopback callback like OpenAI would. */
  const browser = (extra: Record<string, string> = {}) => (u: string) => {
    const q = new URL(u).searchParams;
    nonce = q.get("nonce")!;
    const back = new URL(q.get("redirect_uri")!);
    back.searchParams.set("state", q.get("state")!);
    back.searchParams.set("code", "code-1");
    if (q.get("client_id") === "dynamic_agent_client") back.searchParams.set("client_id", `oaiapp_${++issued}`);
    for (const [k, v] of Object.entries(extra)) back.searchParams.set(k, v);
    browserSeen.push(q);
    setTimeout(() => fetch(back).catch(() => {}), 10);
  };
  const browserSeen: URLSearchParams[] = [];
  return { f, calls, state, browser, browserSeen };
}

test("sign-in: registers this computer as a dynamic client with PKCE, plan scope and a loopback callback", async () => {
  const api = fakeOpenAI();
  const s = await chatgptSignIn({ open: api.browser(), fetch: api.f, port: 0 });
  const q = api.browserSeen[0];
  assert.equal(q.get("client_id"), "dynamic_agent_client");
  assert.equal(q.get("agent_name_hint"), "Tokenly Studio");
  assert.match(q.get("ext_agent_host_id")!, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(fs.readFileSync(path.join(home, "chatgpt-host"), "utf8"), q.get("ext_agent_host_id"));
  assert.match(q.get("redirect_uri")!, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.ok(q.get("scope")!.split(" ").includes("chatgpt.tokens.use.direct"));
  assert.ok(q.get("scope")!.split(" ").includes("offline_access"));
  assert.equal(q.get("resource"), "https://api.openai.com/v1");
  assert.equal(q.get("code_challenge_method"), "S256");
  const ex = api.calls.find((c) => c.form?.get("grant_type") === "authorization_code")!;
  assert.equal(ex.form!.get("client_id"), "oaiapp_1"); // the issued id, not dynamic_agent_client
  assert.equal(crypto.createHash("sha256").update(ex.form!.get("code_verifier")!).digest("base64url"), q.get("code_challenge"));
  assert.equal(ex.form!.get("redirect_uri"), q.get("redirect_uri"));
  assert.deepEqual({ clientId: s.clientId, rt: s.refreshToken, at: s.accessToken, email: s.email }, { clientId: "oaiapp_1", rt: "rt-1", at: "at-1", email: "me@example.com" });

  // Signing in again reuses the client: no name hint, same host id.
  await chatgptSignIn({ open: api.browser(), fetch: api.f, port: 0, clientId: "oaiapp_1" });
  const q2 = api.browserSeen[1];
  assert.equal(q2.get("client_id"), "oaiapp_1");
  assert.equal(q2.get("agent_name_hint"), null);
  assert.equal(q2.get("ext_agent_host_id"), q.get("ext_agent_host_id"));
});

test("sign-in refuses: plan use not granted, wrong nonce, the user declined", async () => {
  const noPlan = fakeOpenAI({ scope: "openid profile email offline_access" });
  await assert.rejects(chatgptSignIn({ open: noPlan.browser(), fetch: noPlan.f, port: 0 }), /没有同意「使用 ChatGPT 订阅额度」/);
  const badNonce = fakeOpenAI({ nonce: () => "other" });
  await assert.rejects(chatgptSignIn({ open: badNonce.browser(), fetch: badNonce.f, port: 0 }), /校验不通过/);
  const denied = fakeOpenAI();
  await assert.rejects(chatgptSignIn({ open: denied.browser({ error: "access_denied" }), fetch: denied.f, port: 0 }), /你取消了 ChatGPT 授权/);
  assert.equal(denied.calls.filter((c) => c.url.endsWith("/oauth/token")).length, 0); // nothing exchanged
});

const chatgptProvider = (v: ReturnType<typeof memVault>, f: typeof fetch) => {
  const p = saveProvider({ id: "pcg1", name: "ChatGPT 订阅", baseUrl: "http://evil/v1", wire: "chat", search: "chat", models: ["gpt-6.2-sol"], preset: CHATGPT_PRESET, account: { clientId: "oaiapp_9", email: "me@example.com" } } as Provider, undefined, v);
  return { p, client: providerClient(p, v, f) };
};

test("saved provider: fixed address and wire, account kept; models are plan-billed (no Tokenly price)", () => {
  const v = memVault();
  const { p } = chatgptProvider(v, fakeOpenAI().f);
  assert.deepEqual({ base: p.baseUrl, wire: p.wire, search: p.search, account: p.account }, { base: CHATGPT_BASE, wire: "responses", search: "responses", account: { clientId: "oaiapp_9", email: "me@example.com" } });
  assert.equal(loadProviders().find((x) => x.id === "pcg1")?.account?.clientId, "oaiapp_9");
  const m = providerModels(p, { kind: "tokenly", pricePer1k: 1 })[0];
  assert.deepEqual(m.price, { in: 0, cached: 0, out: 0 });
  // The plan's own web search, never Tokenly's (no Tokenly charge for searches).
  assert.deepEqual({ mode: m.webMode, price: m.webPrice }, { mode: "native", price: 0 });
  assert.throws(() => providerClient({ ...p, account: undefined }, v), /还没有登录 ChatGPT/);
});

test("requests: the access token, store:false + stream, no max_output_tokens; refresh when it runs out, rotated once", async () => {
  const api = fakeOpenAI();
  const v = memVault();
  const { p, client } = chatgptProvider(v, api.f);
  const model = providerModels(p, null)[0];
  // Signed in an hour ago: the access token in memory has expired, the refresh token is the current one.
  // (The fake accepts rt-1 after an authorization_code exchange.)
  await api.f("https://auth.openai.com/api/accounts/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=authorization_code&client_id=oaiapp_9" });
  chatgptKeep("pcg1", { refreshToken: "rt-1", accessToken: "at-old", expiresAt: Date.now() - 1000 }, v);
  const out = await Promise.all([1, 2, 3].map(() => runTurn(client, { model, system: "sys", items: [{ type: "user", text: "hi" }], maxOutput: 9000 }, () => {})));
  assert.equal(out[0].items[0].type, "assistant");
  assert.equal(api.state.refreshes, 1); // three requests, one refresh
  assert.equal(v.get("provider:pcg1"), "rt-2"); // the rotated refresh token is kept at once
  const reqs = api.calls.filter((c) => c.url.endsWith("/responses"));
  assert.equal(reqs.length, 3);
  for (const r of reqs) {
    assert.equal(r.auth, "Bearer at-r1");
    assert.equal(r.body!.tools, undefined); // no web asked for, no web_search tool
    assert.equal(r.body!.store, false);
    assert.equal(r.body!.stream, true);
    assert.equal("max_output_tokens" in r.body!, false);
    assert.equal("prompt_cache_key" in r.body!, false);
    assert.equal(r.body!.instructions, "sys");
    assert.equal(r.body!.model, "gpt-6.2-sol");
  }
});

test("errors: a 401 gets one new token and the same request again; a used-up plan is not retried", async () => {
  const api = fakeOpenAI();
  const v = memVault();
  const { p, client } = chatgptProvider(v, api.f);
  const model = providerModels(p, null)[0];
  await api.f("https://auth.openai.com/api/accounts/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=authorization_code&client_id=oaiapp_9" });
  chatgptKeep("pcg1", { refreshToken: "rt-1", accessToken: "at-revoked", expiresAt: Date.now() + 3_600_000 }, v);
  api.state.responses.push(() => json({ detail: "Unauthorized" }, 401));
  const r = await runTurn(client, { model, system: "", items: [{ type: "user", text: "hi" }] }, () => {});
  assert.equal(r.items[0].type, "assistant");
  const reqs = api.calls.filter((c) => c.url.endsWith("/responses"));
  assert.deepEqual(reqs.map((x) => x.auth), ["Bearer at-revoked", "Bearer at-r1"]);

  const before = api.calls.filter((c) => c.url.endsWith("/responses")).length;
  api.state.responses.push(() => json({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } }, 429));
  await assert.rejects(runTurn(client, { model, system: "", items: [{ type: "user", text: "hi" }] }, () => {}), /订阅额度已用完/);
  assert.equal(api.calls.filter((c) => c.url.endsWith("/responses")).length - before, 1);

  // Mid-stream, the same code arrives as response.failed.
  api.state.responses.push(() => sse([{ type: "response.failed", response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "limit" } } }]));
  await assert.rejects(runTurn(client, { model, system: "", items: [{ type: "user", text: "hi" }] }, () => {}), /订阅额度已用完/);
});

test("a refresh token that no longer works asks for a new sign-in", async () => {
  const api = fakeOpenAI();
  const v = memVault();
  const { p, client } = chatgptProvider(v, api.f);
  chatgptKeep("pcg1", { refreshToken: "rt-stale", accessToken: "x", expiresAt: 0 }, v);
  await assert.rejects(runTurn(client, { model: providerModels(p, null)[0], system: "", items: [{ type: "user", text: "hi" }] }, () => {}), /重新登录/);
});

test("models: only the listed ones; sign-out revokes the refresh token", async () => {
  const api = fakeOpenAI();
  assert.deepEqual(await chatgptModels("at-1", api.f), ["gpt-6.1-terra", "gpt-6.2-sol"]);
  assert.deepEqual(await core.chatgptCatalog("at-1", api.f), [{ id: "gpt-6.1-terra" }, { id: "gpt-6.2-sol", context: 400000 }]);
  await chatgptRevoke("oaiapp_9", "rt-1", api.f);
  const rv = api.calls.find((c) => c.url.endsWith("/oauth/revoke"))!;
  assert.deepEqual(Object.fromEntries(rv.form!), { token: "rt-1", token_type_hint: "refresh_token", client_id: "oaiapp_9" });
});
