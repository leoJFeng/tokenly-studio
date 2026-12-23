// Web search services (docs/27): each one's request and reply as the open-source clients send and read
// them, against a fake fetch. No network, no spend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-search-"));
process.env.TOKENLY_HOME = home;
const core = await import("../src/index.ts");
const { searchService, chainServices, usableSearch, searchFallbackOf, saveSearchOrder, loadSearchOrder, saveSearchKey, searchChain, providerModels, SEARCH_SERVICES } = core;

function memVault() {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), delete: (k: string) => void m.delete(k) };
}
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
type Seen = { url: string; method: string; headers: Record<string, string>; body?: Record<string, unknown> };
function fake(reply: (s: Seen) => Response) {
  const seen: Seen[] = [];
  const f = (async (u: string | URL, init?: RequestInit) => {
    const s: Seen = { url: String(u), method: init?.method ?? "GET", headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: init?.body ? JSON.parse(String(init.body)) : undefined };
    seen.push(s);
    return reply(s);
  }) as typeof fetch;
  return { f, seen };
}

// id → [the reply the service sends, what must be in the request]
const cases: Record<string, { reply: unknown; check: (s: Seen) => void; entry?: Record<string, string> }> = {
  tavily: { reply: { results: [{ title: "T", url: "https://a", content: "S" }] }, check: (s) => (assert.equal(s.url, "https://api.tavily.com/search"), assert.equal(s.headers.Authorization, "Bearer K"), assert.equal(s.body!.query, "q")) },
  brave: { reply: { web: { results: [{ title: "T", url: "https://a", description: "S" }] } }, check: (s) => (assert.match(s.url, /^https:\/\/api\.search\.brave\.com\/res\/v1\/web\/search\?q=q&count=6$/), assert.equal(s.headers["X-Subscription-Token"], "K")) },
  exa: { reply: { results: [{ title: "T", url: "https://a", text: "S" }] }, check: (s) => (assert.equal(s.url, "https://api.exa.ai/search"), assert.equal(s.headers["x-api-key"], "K"), assert.equal(s.body!.numResults, 6)) },
  serper: { reply: { organic: [{ title: "X", link: "https://b", snippet: "Y", position: 2 }, { title: "T", link: "https://a", snippet: "S", position: 1 }] }, check: (s) => (assert.equal(s.url, "https://google.serper.dev/search"), assert.equal(s.headers["X-API-KEY"], "K"), assert.equal(s.body!.q, "q")) },
  jina: { reply: { data: [{ title: "T", url: "https://a", description: "S" }] }, check: (s) => (assert.equal(s.url, "https://s.jina.ai/q"), assert.equal(s.headers.Authorization, "Bearer K")) },
  perplexity: { reply: { results: [{ title: "T", url: "https://a", snippet: "S" }] }, check: (s) => (assert.equal(s.url, "https://api.perplexity.ai/search"), assert.equal(s.body!.max_results, 6)) },
  firecrawl: { reply: { data: { web: [{ title: "T", url: "https://a", description: "S" }] } }, check: (s) => (assert.equal(s.url, "https://api.firecrawl.dev/v2/search"), assert.equal(s.body!.limit, 6)) },
  kagi: { reply: { data: { search: [{ title: "T", url: "https://a", snippet: "S" }] } }, check: (s) => (assert.equal(s.url, "https://kagi.com/api/v1/search"), assert.equal(s.body!.query, "q")) },
  serpapi: { reply: { organic_results: [{ title: "T", link: "https://a", snippet: "S", position: 1 }] }, check: (s) => assert.match(s.url, /^https:\/\/serpapi\.com\/search\?engine=google&q=q&api_key=K$/) },
  "google-pse": { entry: { cx: "C" }, reply: { items: [{ title: "T", link: "https://a", snippet: "S" }] }, check: (s) => assert.match(s.url, /customsearch\/v1\?key=K&cx=C&q=q&num=6$/) },
  searxng: { entry: { url: "http://10.0.0.2:8888/" }, reply: { results: [{ title: "X", url: "https://b", content: "Y", score: 1 }, { title: "T", url: "https://a", content: "S", score: 9 }] }, check: (s) => assert.match(s.url, /^http:\/\/10\.0\.0\.2:8888\/search\?q=q&format=json/) },
  bocha: { reply: { code: 200, data: { webPages: { value: [{ name: "T", url: "https://a", summary: "S" }] } } }, check: (s) => (assert.equal(s.url, "https://api.bochaai.com/v1/web-search"), assert.equal(s.body!.summary, true)) },
  zhipu: { reply: { search_result: [{ title: "T", link: "https://a", content: "S" }] }, check: (s) => (assert.equal(s.url, "https://open.bigmodel.cn/api/paas/v4/web_search"), assert.equal(s.body!.search_query, "q"), assert.equal(s.body!.search_engine, "search_std")) },
};

test("search: every service sends its request and reads its reply into the same hits", async () => {
  for (const def of SEARCH_SERVICES.filter((d) => d.id !== "tokenly")) {
    const c = cases[def.id];
    assert.ok(c, `no test for ${def.id}`);
    const { f, seen } = fake(() => json(c.reply));
    const hits = await searchService({ id: def.id, ...c.entry } as never, def.key === "none" ? "" : "K", f).search("q");
    assert.equal(seen.length, 1, def.id);
    c.check(seen[0]);
    assert.deepEqual(hits[0], { title: "T", url: "https://a", snippet: "S" }, def.id);
  }
});

test("search: a key is required where the service needs one; errors name the service", async () => {
  assert.throws(() => searchService({ id: "brave" }, ""), /Brave Search 还没有填 key/);
  const { f } = fake(() => json({ message: "bad key" }, 401));
  await assert.rejects(searchService({ id: "exa" }, "K", f).search("q"), /Exa：key 无效或没有权限 bad key/);
  const b = fake(() => json({ code: 403, msg: "余额不足" }));
  await assert.rejects(searchService({ id: "bocha" }, "K", b.f).search("q"), /博查：403 余额不足/);
});

test("search: pages are read by the service when it can, else on this computer", async () => {
  const exa = fake(() => json({ results: [{ title: "P", url: "https://a", text: "body" }] }));
  assert.deepEqual(await searchService({ id: "exa" }, "K", exa.f).read("https://a"), { url: "https://a", title: "P", content: "body", truncated: false });
  assert.equal(exa.seen[0].url, "https://api.exa.ai/contents");
  const jina = fake(() => json({ data: { title: "P", url: "https://a", content: "body" } }));
  await searchService({ id: "jina", url: "https://s.jinaai.cn" }, "K", jina.f).read("https://a");
  assert.equal(jina.seen[0].url, "https://r.jinaai.cn/https://a");
  // Brave cannot read: the page itself is fetched (reader.ts; public address by name, no service call).
  const local = fake(() => new Response(`<html><title>P</title><body><p>hello page ${"some readable text. ".repeat(40)}</p></body></html>`, { headers: { "Content-Type": "text/html" } }));
  const page = await searchService({ id: "brave" }, "K", local.f).read("https://example.com/");
  assert.equal(local.seen[0].url, "https://example.com/");
  assert.match(page.content, /hello page/);
});

test("search: the chain goes to the next service on an error, and says why when all fail", async () => {
  const bad = { search: async () => { throw new Error("down"); }, read: async () => { throw new Error("down"); } };
  const good = { search: async () => [{ title: "T", url: "https://a", snippet: "S" }], read: async (u: string) => ({ url: u, title: "", content: "x", truncated: false }) };
  const c = chainServices([{ name: "A", svc: bad }, { name: "B", svc: good }])!;
  assert.equal((await c.search("q"))[0].title, "T");
  const none = chainServices([{ name: "A", svc: bad }])!;
  await assert.rejects(none.search("q"), /联网搜索失败。A：down/);
  assert.equal(chainServices([]), null);
});

test("search: order and keys decide what is usable; the catalog names the first", () => {
  const v = memVault();
  assert.equal(loadSearchOrder(), null);
  // Never set: Tokenly when signed in, then a saved Tavily key (the old behaviour).
  assert.deepEqual(usableSearch(true, v).map((u) => u.def.id), ["tokenly"]);
  saveSearchKey("tavily", "tvly-1", v);
  assert.deepEqual(usableSearch(false, v).map((u) => u.def.id), ["tavily"]);
  saveSearchOrder([{ id: "brave" }, { id: "google-pse" }, { id: "searxng", url: "http://h:8080/" }, { id: "brave" }, { id: "nope" } as never]);
  assert.deepEqual(loadSearchOrder(), [{ id: "brave" }, { id: "google-pse" }, { id: "searxng", url: "http://h:8080" }]);
  // Brave without a key and Google without a cx are skipped; SearXNG takes none.
  assert.deepEqual(usableSearch(true, v).map((u) => u.def.id), ["searxng"]);
  saveSearchKey("brave", "B", v);
  const usable = usableSearch(true, v);
  assert.deepEqual(usable.map((u) => u.def.id), ["brave", "searxng"]);
  const fb = searchFallbackOf(usable, 1);
  assert.deepEqual(fb, { kind: "service", name: "Brave Search" });
  assert.deepEqual(searchFallbackOf(usableSearch(true, v).slice(0, 0), 1), null);
  const m = providerModels({ id: "p1", name: "DeepSeek", baseUrl: "https://x", wire: "chat", search: "none", models: ["m"], preset: "custom" }, fb)[0];
  assert.deepEqual({ mode: m.webMode, by: m.webBy, price: m.webPrice }, { mode: "tools", by: "Brave Search", price: 0 });
  assert.ok(searchChain(usable, null));
  saveSearchKey("brave", "", v);
  assert.equal(v.get("search:brave"), null);
});

test("routes: Tokenly's models need the login; own models go to their provider; no search service, no tool search", () => {
  const { modelRoutes } = core;
  const r = modelRoutes(() => null);
  assert.throws(() => r.clientFor({ id: "gpt-x", name: "gpt-x", wire: "responses", context: 1, price: { in: 0, cached: 0, out: 0 } } as never), /请先登录 Tokenly/);
  assert.throws(() => r.clientFor({ id: "gone::m", provider: { id: "gone", name: "旧服务商" } } as never), /服务商「旧服务商」已删除/);
  assert.equal(r.webFor({ id: "gpt-x" } as never), undefined);
});
