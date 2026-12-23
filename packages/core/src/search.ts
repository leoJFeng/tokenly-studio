/**
 * Web search services for models without a search of their own (docs/27). The user picks one or more in
 * order; a failing one hands over to the next. Request shapes follow the open-source clients that have
 * shipped them (Open WebUI backend/open_webui/retrieval/web/*.py, Cherry Studio packages/web-search),
 * read 2026-12-23; each is marked tested or not in docs/27.
 * Settings in ~/.tokenly/search.json (order, addresses); keys in the OS credential store as
 * "search:<id>" (Tavily's name since docs/11, so a saved Tavily key carries over).
 */
import fs from "node:fs";
import path from "node:path";
import { ApiError } from "./api.ts";
import { osVault, type Vault } from "./auth.ts";
import { STUDIO_HOME } from "./context.ts";
import { localRead } from "./reader.ts";
import type { WebHit, WebPage, WebService } from "./web.ts";

export type SearchServiceId = "tokenly" | "tavily" | "brave" | "exa" | "serper" | "jina" | "perplexity" | "firecrawl" | "kagi" | "serpapi" | "google-pse" | "searxng" | "bocha" | "zhipu";

export type SearchServiceDef = {
  id: SearchServiceId;
  name: string;
  /** "required": no use without one; "optional": works without (rate-limited or self-hosted). */
  key: "required" | "optional" | "none";
  keyHint?: string;
  /** Address the user may change (self-hosted SearXNG / Firecrawl); `url` is the default. */
  url?: string;
  urlEditable?: boolean;
  /** Google Programmable Search: the search engine id (cx). */
  needsCx?: boolean;
  /** Reads pages itself; others read on this computer (reader.ts). */
  reads: boolean;
  /** Where to get a key. */
  site: string;
  note?: string;
};

export const SEARCH_SERVICES: SearchServiceDef[] = [
  { id: "tokenly", name: "Tokenly", key: "none", reads: true, site: "https://viptokenly.com", note: "登录 Tokenly 后可用，每次约 $0.001，扣 Tokenly 余额" },
  { id: "tavily", name: "Tavily", key: "required", keyHint: "tvly-…", reads: true, site: "https://tavily.com", note: "每月有免费额度" },
  { id: "brave", name: "Brave Search", key: "required", reads: false, site: "https://brave.com/search/api/" },
  { id: "exa", name: "Exa", key: "required", reads: true, site: "https://exa.ai" },
  { id: "serper", name: "Serper（Google 结果）", key: "required", reads: false, site: "https://serper.dev" },
  { id: "jina", name: "Jina", key: "required", keyHint: "jina_…", url: "https://s.jina.ai", reads: true, site: "https://jina.ai", note: "国内可用镜像 s.jinaai.cn" },
  { id: "perplexity", name: "Perplexity Search", key: "required", keyHint: "pplx-…", reads: false, site: "https://www.perplexity.ai/api-platform" },
  { id: "firecrawl", name: "Firecrawl", key: "optional", keyHint: "fc-…", url: "https://api.firecrawl.dev", urlEditable: true, reads: true, site: "https://firecrawl.dev", note: "自建时填自己的地址，可以不填 key" },
  { id: "kagi", name: "Kagi", key: "required", reads: false, site: "https://kagi.com/api" },
  { id: "serpapi", name: "SerpApi（Google 结果）", key: "required", reads: false, site: "https://serpapi.com" },
  { id: "google-pse", name: "Google 可编程搜索", key: "required", needsCx: true, reads: false, site: "https://programmablesearchengine.google.com", note: "还要填搜索引擎 ID（cx）" },
  { id: "searxng", name: "SearXNG（自建）", key: "none", url: "http://127.0.0.1:8080", urlEditable: true, reads: false, site: "https://docs.searxng.org", note: "自己部署，要在 settings.yml 的 search.formats 里打开 json" },
  { id: "bocha", name: "博查", key: "required", reads: false, site: "https://open.bochaai.com" },
  { id: "zhipu", name: "智谱 Web Search", key: "required", reads: false, site: "https://open.bigmodel.cn" },
];

export type SearchEntry = { id: SearchServiceId; url?: string; cx?: string };
export const searchDef = (id: string) => SEARCH_SERVICES.find((s) => s.id === id);

const file = () => path.join(STUDIO_HOME(), "search.json");
const keyName = (id: string) => `search:${id}`;

/** The user's services in order; null = never set (the apps keep the old default: Tokenly, then Tavily). */
export function loadSearchOrder(): SearchEntry[] | null {
  try {
    const j = JSON.parse(fs.readFileSync(file(), "utf8"));
    return Array.isArray(j?.order) ? j.order.filter((e: SearchEntry) => searchDef(e?.id)) : null;
  } catch {
    return null;
  }
}
export function saveSearchOrder(order: SearchEntry[]) {
  const clean = order
    .filter((e) => searchDef(e?.id))
    .map((e) => ({ id: e.id, ...(e.url?.trim() ? { url: e.url.trim().replace(/\/+$/, "") } : {}), ...(e.cx?.trim() ? { cx: e.cx.trim() } : {}) }))
    .filter((e, i, a) => a.findIndex((x) => x.id === e.id) === i);
  fs.mkdirSync(STUDIO_HOME(), { recursive: true });
  fs.writeFileSync(file() + ".tmp", JSON.stringify({ order: clean }, null, 2));
  fs.renameSync(file() + ".tmp", file());
  return clean;
}
export const searchKey = (id: string, v: Vault = osVault) => v.get(keyName(id));
export function saveSearchKey(id: string, key: string, v: Vault = osVault) {
  if (key.trim()) v.set(keyName(id), key.trim());
  else v.delete(keyName(id));
}

const MAX = 6;
const cut = (s: unknown, n = 400) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const hit = (title: unknown, url: unknown, snippet: unknown): WebHit => ({ title: cut(title, 200), url: String(url ?? ""), snippet: cut(snippet) });
const page = (url: string, title: unknown, content: unknown): WebPage => {
  const text = String(content ?? "");
  const max = 20_000;
  if (!text.trim()) throw new Error("读不到这个网页");
  return { url, title: cut(title, 200) || url, content: text.slice(0, max), truncated: text.length > max };
};

/** One service as a WebService. `key` "" when it takes none. */
export function searchService(e: SearchEntry, key: string, f: typeof fetch = fetch): WebService {
  const def = searchDef(e.id);
  if (!def) throw new Error(`未知的搜索服务 ${e.id}`);
  if (def.key === "required" && !key) throw new Error(`${def.name} 还没有填 key`);
  const base = (e.url || def.url || "").replace(/\/+$/, "");
  async function call<T>(url: string, init: RequestInit = {}): Promise<T> {
    const r = await f(url, { ...init, signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    let j: unknown = {};
    try {
      j = JSON.parse(text);
    } catch {}
    if (!r.ok) {
      const o = j as { error?: { message?: string } | string; message?: string; detail?: unknown; msg?: string };
      const msg = (typeof o.error === "string" ? o.error : o.error?.message) ?? o.message ?? o.msg ?? (typeof o.detail === "string" ? o.detail : "") ?? "";
      throw new ApiError(r.status, `${def!.name}：${r.status === 401 || r.status === 403 ? "key 无效或没有权限" : r.status === 429 ? "请求太频繁或额度用完" : r.status} ${String(msg || text.slice(0, 160))}`.trim());
    }
    return j as T;
  }
  const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...headers }, body: JSON.stringify(body) });
  const bearer = { Authorization: `Bearer ${key}` };
  const local = (url: string) => localRead(url, f);

  const search = async (q: string): Promise<WebHit[]> => {
    switch (e.id) {
      case "tavily": {
        const j = await call<{ results?: { title?: string; url?: string; content?: string }[] }>("https://api.tavily.com/search", json({ query: q, max_results: MAX }, bearer));
        return (j.results ?? []).map((x) => hit(x.title, x.url, x.content));
      }
      case "brave": {
        const j = await call<{ web?: { results?: { title?: string; url?: string; description?: string }[] } }>(`https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q, count: String(MAX) })}`, { headers: { Accept: "application/json", "X-Subscription-Token": key } });
        return (j.web?.results ?? []).map((x) => hit(x.title, x.url, x.description));
      }
      case "exa": {
        const j = await call<{ results?: { title?: string | null; url?: string; text?: string }[] }>("https://api.exa.ai/search", json({ query: q, numResults: MAX, type: "auto", contents: { text: { maxCharacters: 1500 } } }, { "x-api-key": key }));
        return (j.results ?? []).map((x) => hit(x.title, x.url, x.text));
      }
      case "serper": {
        const j = await call<{ organic?: { title?: string; link?: string; snippet?: string; position?: number }[] }>("https://google.serper.dev/search", json({ q, num: MAX }, { "X-API-KEY": key }));
        return (j.organic ?? []).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).map((x) => hit(x.title, x.link, x.snippet));
      }
      case "jina": {
        const j = await call<{ data?: { title?: string; url?: string; content?: string; description?: string }[] }>(`${base}/${encodeURIComponent(q)}`, { headers: { Accept: "application/json", "X-Retain-Images": "none", ...bearer } });
        return (j.data ?? []).slice(0, MAX).map((x) => hit(x.title, x.url, x.description || x.content));
      }
      case "perplexity": {
        const j = await call<{ results?: { title?: string; url?: string; snippet?: string }[] }>("https://api.perplexity.ai/search", json({ query: q, max_results: MAX }, bearer));
        return (j.results ?? []).map((x) => hit(x.title, x.url, x.snippet));
      }
      case "firecrawl": {
        type R = { title?: string; url?: string; description?: string; snippet?: string; metadata?: { title?: string; description?: string; sourceURL?: string; url?: string } };
        const j = await call<{ data?: R[] | { web?: R[] } }>(`${base.endsWith("/v2") ? base : base + "/v2"}/search`, json({ query: q, limit: MAX, ignoreInvalidURLs: true }, key ? bearer : {}));
        const list = Array.isArray(j.data) ? j.data : (j.data?.web ?? []);
        return list.map((x) => hit(x.title ?? x.metadata?.title, x.url ?? x.metadata?.url ?? x.metadata?.sourceURL, x.description ?? x.snippet ?? x.metadata?.description));
      }
      case "kagi": {
        const j = await call<{ data?: { search?: { title?: string; url?: string; snippet?: string }[] } }>("https://kagi.com/api/v1/search", json({ query: q, limit: MAX }, bearer));
        return (j.data?.search ?? []).map((x) => hit(x.title, x.url, x.snippet));
      }
      case "serpapi": {
        const j = await call<{ organic_results?: { title?: string; link?: string; snippet?: string; position?: number }[] }>(`https://serpapi.com/search?${new URLSearchParams({ engine: "google", q, api_key: key })}`);
        return (j.organic_results ?? []).sort((a, b) => (a.position ?? 0) - (b.position ?? 0)).slice(0, MAX).map((x) => hit(x.title, x.link, x.snippet));
      }
      case "google-pse": {
        if (!e.cx) throw new Error("Google 可编程搜索还没有填搜索引擎 ID（cx）");
        const j = await call<{ items?: { title?: string; link?: string; snippet?: string }[] }>(`https://www.googleapis.com/customsearch/v1?${new URLSearchParams({ key, cx: e.cx, q, num: String(MAX) })}`);
        return (j.items ?? []).map((x) => hit(x.title, x.link, x.snippet));
      }
      case "searxng": {
        const j = await call<{ results?: { title?: string; url?: string; content?: string; score?: number }[] }>(`${base}/search?${new URLSearchParams({ q, format: "json", pageno: "1", safesearch: "1" })}`, { headers: { Accept: "application/json", ...(key ? bearer : {}) } });
        return (j.results ?? []).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, MAX).map((x) => hit(x.title, x.url, x.content));
      }
      case "bocha": {
        const j = await call<{ code?: number; msg?: string; data?: { webPages?: { value?: { name?: string; url?: string; summary?: string | null; snippet?: string | null }[] } } }>("https://api.bochaai.com/v1/web-search", json({ query: q, count: MAX, summary: true, freshness: "noLimit" }, bearer));
        if (j.code !== undefined && j.code !== 200) throw new Error(`博查：${j.code} ${j.msg ?? ""}`.trim());
        return (j.data?.webPages?.value ?? []).map((x) => hit(x.name, x.url, x.summary || x.snippet));
      }
      case "zhipu": {
        const j = await call<{ search_result?: { title?: string; link?: string; content?: string }[] }>("https://open.bigmodel.cn/api/paas/v4/web_search", json({ search_query: q, search_engine: "search_std", search_intent: false }, bearer));
        return (j.search_result ?? []).slice(0, MAX).map((x) => hit(x.title, x.link, x.content));
      }
      default:
        throw new Error(`${def.name} 不能在这里直接调用`);
    }
  };

  const read = async (url: string): Promise<WebPage> => {
    switch (e.id) {
      case "tavily": {
        const j = await call<{ results?: { url?: string; raw_content?: string }[] }>("https://api.tavily.com/extract", json({ urls: [url] }, bearer));
        return page(j.results?.[0]?.url ?? url, url, j.results?.[0]?.raw_content);
      }
      case "exa": {
        const j = await call<{ results?: { title?: string | null; url?: string; text?: string }[] }>("https://api.exa.ai/contents", json({ urls: [url], text: true }, { "x-api-key": key }));
        return page(j.results?.[0]?.url ?? url, j.results?.[0]?.title, j.results?.[0]?.text);
      }
      case "jina": {
        // The reader host next to the search host: s.jina.ai → r.jina.ai, s.jinaai.cn → r.jinaai.cn.
        const reader = base.replace(/\/\/s\./, "//r.");
        const j = await call<{ data?: { title?: string; url?: string; content?: string } }>(`${reader}/${url}`, { headers: { Accept: "application/json", "X-Retain-Images": "none", ...bearer } });
        return page(j.data?.url ?? url, j.data?.title, j.data?.content);
      }
      case "firecrawl": {
        const j = await call<{ data?: { markdown?: string; metadata?: { title?: string; sourceURL?: string } } }>(`${base.endsWith("/v2") ? base : base + "/v2"}/scrape`, json({ url, formats: ["markdown"] }, key ? bearer : {}));
        return page(j.data?.metadata?.sourceURL ?? url, j.data?.metadata?.title, j.data?.markdown);
      }
      default:
        return local(url);
    }
  };
  return { search, read };
}

/**
 * Several services as one: each call goes to the first, and on an error to the next. Reading falls back
 * to this computer when every service fails. `names` say who answered (for the tool label).
 */
export function chainServices(list: { name: string; svc: WebService }[], f: typeof fetch = fetch): WebService | null {
  if (!list.length) return null;
  const tryAll = async <T>(go: (s: WebService) => Promise<T>, last?: () => Promise<T>): Promise<T> => {
    const errors: string[] = [];
    for (const { name, svc } of list) {
      try {
        return await go(svc);
      } catch (e) {
        errors.push(`${name}：${(e as Error).message}`);
      }
    }
    if (last) return last();
    throw new Error(`联网搜索失败。${errors.join("；")}`);
  };
  return {
    search: (q) => tryAll((s) => s.search(q)),
    read: (u) => tryAll((s) => s.read(u), () => localRead(u, f)),
  };
}

/** The services that can run now, in the user's order (never set: Tokenly when signed in, then a saved Tavily key). */
export function usableSearch(signedIn: boolean, v: Vault = osVault): { entry: SearchEntry; def: SearchServiceDef; key: string }[] {
  const order = loadSearchOrder() ?? [{ id: "tokenly" as const }, { id: "tavily" as const }];
  return order.flatMap((entry) => {
    const def = searchDef(entry.id)!;
    if (def.id === "tokenly") return signedIn ? [{ entry, def, key: "" }] : [];
    const key = searchKey(def.id, v) ?? "";
    if (def.key === "required" && !key) return [];
    if (def.needsCx && !entry.cx) return [];
    return [{ entry, def, key }];
  });
}

/** What the catalog says about search for models without their own (who answers first; Tokenly's price when it is first). */
export function searchFallbackOf(usable: { def: SearchServiceDef }[], tokenlyPricePer1k: number) {
  if (!usable.length) return null;
  if (usable[0].def.id === "tokenly") return { kind: "tokenly" as const, pricePer1k: tokenlyPricePer1k };
  return { kind: "service" as const, name: usable[0].def.name.replace(/（.*）$/, "") };
}

/** The usable services as one WebService; `tokenly` is Tokenly's (webService with the login), when signed in. */
export function searchChain(usable: { entry: SearchEntry; def: SearchServiceDef; key: string }[], tokenly: WebService | null, f: typeof fetch = fetch): WebService | null {
  const list = usable.flatMap((u) => (u.def.id === "tokenly" ? (tokenly ? [{ name: "Tokenly", svc: tokenly }] : []) : [{ name: u.def.name, svc: searchService(u.entry, u.key, f) }]));
  return chainServices(list, f);
}
