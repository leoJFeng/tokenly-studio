/**
 * The user's own model providers (bring your own key, docs/11): any OpenAI-compatible API.
 * Settings live in ~/.tokenly/providers.json; each key lives in the OS credential store
 * ("provider:<id>"), never in a file. Their models appear next to Tokenly's as "<id>::<model>".
 * Tokenly never prices them: the apps show tokens (and a cost only when the provider reports one).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ApiError, authHeaders, friendly, type Client } from "./api.ts";
import { osVault, type Vault } from "./auth.ts";
import { CHATGPT_BASE, CHATGPT_PRESET, chatgptForget, chatgptToken } from "./chatgpt.ts";
import { STUDIO_HOME } from "./context.ts";
import type { ComfyWorkflow } from "./comfy.ts";
import { defaultMediaApis, IMAGE_APIS, mediaKind, VIDEO_APIS, type ImageApi, type MediaKind, type MediaTarget, type VideoApi } from "./media.ts";
import type { ModelInfo, Wire } from "./models.ts";
import type { WebHit, WebPage, WebService } from "./web.ts";

/**
 * How a provider searches the web by itself:
 * - "responses": the `web_search` tool on /responses (OpenAI, Qwen Token Plan; needs wire "responses");
 * - "chat": `enable_search: true` on /chat/completions (Qwen / DashScope; needs wire "chat");
 * - "anthropic": Anthropic's server-side web_search tool on /messages (needs wire "anthropic");
 * - "none": it cannot; the apps fall back to Tokenly's search (when signed in) or the user's Tavily key.
 */
export type ProviderSearch = "responses" | "chat" | "anthropic" | "none";

export type Provider = {
  id: string;
  name: string;
  baseUrl: string;
  wire: Wire;
  search: ProviderSearch;
  /** The models the user picked from the provider's list. */
  models: string[];
  /** Which preset it was made from (for the settings form), or "custom". */
  preset: string;
  /** Context window assumed for its models (input tokens). */
  context?: number;
  /** Every model id the provider offered at the last check: anything else it lists later is new. */
  known?: string[];
  /** 「创作」(docs/13): the API shapes for pictures and videos; unset = guessed from the address. */
  imageApi?: ImageApi;
  videoApi?: VideoApi;
  /** What a model is when its name does not tell (set when adding a model by hand). */
  kinds?: Record<string, ModelKind>;
  /** A ComfyUI provider's imported workflows by name; their names are its models (docs/15 §B). */
  workflows?: Record<string, ComfyWorkflow>;
  /** 「ChatGPT 订阅」(docs/24): the OAuth client issued at sign-in and whose account it is. No key typed. */
  account?: { clientId: string; email?: string };
};
export type ModelKind = "chat" | MediaKind;

/** `oauth`: signed in through the browser instead of a key (ChatGPT 订阅, docs/24). */
export type Preset = { id: string; name: string; baseUrl: string; wire: Wire; search: ProviderSearch; keyHint?: string; note?: string; noKey?: boolean; oauth?: boolean };

/**
 * Starting points for the settings form. Only the search modes we tested are set (docs/11);
 * everything else starts at "none" and can be probed with 「测试联网」.
 */
export const PRESETS: Preset[] = [
  { id: "qwen-token-plan", name: "千问 Token Plan", baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", wire: "chat", search: "chat", keyHint: "sk-sp-…", note: "包月套餐，仅限本人在编程/智能体工具里交互使用" },
  { id: "dashscope", name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", wire: "chat", search: "none" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", wire: "chat", search: "none" },
  { id: "moonshot", name: "Kimi（月之暗面）", baseUrl: "https://api.moonshot.cn/v1", wire: "chat", search: "none" },
  { id: "zhipu", name: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", wire: "chat", search: "none" },
  { id: "siliconflow", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1", wire: "chat", search: "none" },
  { id: "ark", name: "火山方舟", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", wire: "chat", search: "none" },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", wire: "chat", search: "none" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", wire: "responses", search: "responses" },
  // The plan's models take OpenAI's own web_search tool (supports_search_tool; tried 2026-12-23), paid by the plan.
  { id: CHATGPT_PRESET, name: "ChatGPT 订阅", baseUrl: CHATGPT_BASE, wire: "responses", search: "responses", oauth: true, note: "使用 ChatGPT 登录（Go / Plus / Pro / Business），调用从你的订阅额度里扣，不用 API key。" },
  // Gemini API's OpenAI-compatible route (ai.google.dev/gemini-api/docs/openai); a Google AI Studio key. Not the
  // Google AI Pro/Ultra subscription: Google offers third-party apps no sign-in for it (docs/26 1b).
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", wire: "chat", search: "none", keyHint: "AIza…", note: "在 Google AI Studio（aistudio.google.com）申请 key，有免费额度。用的是 API key，不是 Google AI Pro 订阅。" },
  { id: "anthropic", name: "Anthropic（Claude）", baseUrl: "https://api.anthropic.com/v1", wire: "anthropic", search: "anthropic", keyHint: "sk-ant-…" },
  { id: "comfyui", name: "ComfyUI（本机或自建）", baseUrl: "http://127.0.0.1:8188", wire: "chat", search: "none", noKey: true, note: "ComfyUI 不是对话服务：在下面导入工作流（ComfyUI 菜单「工作流 → 导出（API）」得到的 JSON），它们会出现在「创作」里。" },
  { id: "ollama", name: "本机 Ollama", baseUrl: "http://localhost:11434/v1", wire: "chat", search: "none", noKey: true },
  { id: "custom", name: "自定义（OpenAI 兼容）", baseUrl: "", wire: "chat", search: "none" },
  { id: "custom-anthropic", name: "自定义（Anthropic 兼容）", baseUrl: "", wire: "anthropic", search: "none" },
];

export const REF_SEP = "::";
export const modelRef = (providerId: string, model: string) => `${providerId}${REF_SEP}${model}`;
/** "<providerId>::<model>" → its parts; null for Tokenly ids. */
export function parseRef(id: string): { provider: string; model: string } | null {
  const i = id.indexOf(REF_SEP);
  return i > 0 ? { provider: id.slice(0, i), model: id.slice(i + REF_SEP.length) } : null;
}

const file = () => path.join(STUDIO_HOME(), "providers.json");
const keyName = (id: string) => `provider:${id}`;
const TAVILY = "search:tavily";

export function loadProviders(): Provider[] {
  try {
    const j = JSON.parse(fs.readFileSync(file(), "utf8"));
    const list: Provider[] = Array.isArray(j) ? j.filter((p) => p && typeof p.id === "string" && typeof p.baseUrl === "string") : [];
    // ChatGPT 订阅 saved before 2026-12-23 had search "none": the plan searches by itself (docs/24).
    return list.map((p) => (p.preset === CHATGPT_PRESET ? { ...p, baseUrl: CHATGPT_BASE, wire: "responses", search: "responses" } : p));
  } catch {
    return [];
  }
}
function writeProviders(list: Provider[]) {
  fs.mkdirSync(STUDIO_HOME(), { recursive: true });
  fs.writeFileSync(file() + ".tmp", JSON.stringify(list, null, 2));
  fs.renameSync(file() + ".tmp", file());
}

export const newProviderId = () => "p" + crypto.randomBytes(3).toString("hex");

export function cleanBaseUrl(u: string) {
  const s = String(u ?? "").trim().replace(/\/+$/, "").replace(/\/(chat\/completions|responses|messages|models)$/, "");
  if (!/^https?:\/\/[^\s/]+/i.test(s)) throw new Error("地址要以 http:// 或 https:// 开头");
  return s;
}

/** Adds or updates a provider. `key`: undefined keeps the stored one, "" removes it. */
export function saveProvider(p: Provider, key?: string, v: Vault = osVault): Provider {
  const clean: Provider = {
    id: /^[a-z0-9]{2,20}$/.test(p.id) ? p.id : newProviderId(),
    name: String(p.name ?? "").trim().slice(0, 40) || "我的服务商",
    baseUrl: cleanBaseUrl(p.baseUrl),
    wire: p.wire === "responses" || p.wire === "anthropic" ? p.wire : "chat",
    search: (["responses", "chat", "anthropic", "none"] as const).includes(p.search) ? p.search : "none",
    models: [...new Set((p.models ?? []).map((m) => String(m).trim()).filter(Boolean))].slice(0, 200),
    preset: String(p.preset ?? "custom"),
    ...(p.context && p.context > 1000 ? { context: Math.floor(p.context) } : {}),
    ...(p.known ? { known: [...new Set(p.known.map(String))].slice(0, 2000) } : {}),
    ...(IMAGE_APIS.includes(p.imageApi as ImageApi) ? { imageApi: p.imageApi } : {}),
    ...(VIDEO_APIS.includes(p.videoApi as VideoApi) ? { videoApi: p.videoApi } : {}),
    ...(p.account && /^[\w.-]{3,200}$/.test(String(p.account.clientId)) ? { account: { clientId: String(p.account.clientId), ...(p.account.email ? { email: String(p.account.email).slice(0, 200) } : {}) } } : {}),
  };
  // ChatGPT 订阅 talks to one address with one wire (docs/24), whatever the form sent.
  if (clean.preset === CHATGPT_PRESET) Object.assign(clean, { baseUrl: CHATGPT_BASE, wire: "responses", search: "responses" });
  const kinds = Object.entries(p.kinds ?? {}).filter(([m, k]) => clean.models.includes(m) && ["chat", "image", "video"].includes(k));
  if (kinds.length) clean.kinds = Object.fromEntries(kinds);
  const wfs = Object.entries(p.workflows ?? {}).filter(([m, w]) => clean.models.includes(m) && w && typeof w.graph === "object" && (w.kind === "image" || w.kind === "video"));
  if (wfs.length) {
    clean.workflows = Object.fromEntries(wfs);
    clean.kinds = { ...(clean.kinds ?? {}), ...Object.fromEntries(wfs.map(([m, w]) => [m, w.kind])) };
  }
  if (key !== undefined) {
    if (key.trim()) v.set(keyName(clean.id), key.trim());
    else v.delete(keyName(clean.id));
  }
  const list = loadProviders().filter((x) => x.id !== clean.id);
  writeProviders([...list, clean]);
  return clean;
}

export function deleteProvider(id: string, v: Vault = osVault) {
  writeProviders(loadProviders().filter((x) => x.id !== id));
  v.delete(keyName(id));
  chatgptForget(id);
}

export const providerKey = (id: string, v: Vault = osVault) => v.get(keyName(id));
/** Last 4 characters, for the settings list. */
export function keyHint(id: string, v: Vault = osVault) {
  const k = providerKey(id, v);
  return k ? `…${k.slice(-4)}` : null;
}

export function providerClient(p: Provider, v: Vault = osVault, f?: typeof fetch): Client {
  if (p.preset === CHATGPT_PRESET) {
    if (!p.account) throw new Error(`「${p.name}」还没有登录 ChatGPT，请在「服务商」里登录`);
    return { baseUrl: CHATGPT_BASE, key: "", provider: p.name, token: chatgptToken(p.id, p.account.clientId, v, f), plan: true, ...(f ? { fetch: f } : {}) };
  }
  return { baseUrl: p.baseUrl, key: providerKey(p.id, v) ?? "", provider: p.name, ...(f ? { fetch: f } : {}) };
}

/** Whether a provider's own search works with how it is called. */
export const nativeSearch = (p: Pick<Provider, "wire" | "search">) => p.search !== "none" && p.search === p.wire;

/**
 * Where the web search of a model without its own comes from (docs/11): Tokenly's service when
 * the user is signed in (billed to Tokenly, per search), else the user's Tavily key, else nowhere.
 */
export type SearchFallback = { kind: "tokenly"; pricePer1k: number } | { kind: "tavily" } | { kind: "service"; name: string } | null;

/** Chat, picture or video: what the user said when adding it, else what its name tells. */
export const modelKind = (p: Pick<Provider, "kinds">, m: string): ModelKind => p.kinds?.[m] ?? mediaKind(m) ?? "chat";
/** The provider's ticked picture and video models (「创作」). */
export const providerMedia = (p: Provider, kind: MediaKind) => p.models.filter((m) => modelKind(p, m) === kind);
/** Where 「创作」 sends a provider's requests. */
export function providerTarget(p: Provider, v: Vault = osVault, f?: typeof fetch): MediaTarget {
  const d = defaultMediaApis(p.baseUrl);
  if (p.workflows) return { client: providerClient(p, v, f), image: "comfyui", video: "comfyui", workflows: p.workflows };
  return { client: providerClient(p, v, f), image: p.imageApi ?? d.image, video: p.videoApi ?? d.video };
}

/** The provider's chat models as catalog entries (picture and video models are 「创作」's). */
export function providerModels(p: Provider, fallback: SearchFallback): ModelInfo[] {
  const own = nativeSearch(p);
  return p.models.filter((m) => modelKind(p, m) === "chat").map((m) => ({
    id: modelRef(p.id, m),
    upstream: m,
    name: m,
    wire: p.wire,
    context: p.context ?? 128_000,
    price: { in: 0, cached: 0, out: 0 },
    provider: { id: p.id, name: p.name },
    webMode: own ? "native" : fallback ? "tools" : null,
    // Only Tokenly's search costs Tokenly money; the provider's own and Tavily are billed elsewhere.
    webPrice: !own && fallback?.kind === "tokenly" ? fallback.pricePer1k : 0,
    ...(own ? { webBy: p.name } : fallback ? { webBy: fallback.kind === "tokenly" ? "Tokenly" : fallback.kind === "service" ? fallback.name : "Tavily" } : {}),
  }));
}

/** Not chat models: images, video, speech, embeddings… (hidden from the default selection). */
export const NON_CHAT = /(image|video|wan\d|tts|asr|audio|realtime|speech|whisper|embed|rerank|moderation|dall-?e|sora|happyhorse|happywan|ocr)/i;

/** GET /models with the key: the ids the provider offers. */
export async function fetchProviderModels(baseUrl: string, key: string, f: typeof fetch = fetch, wire: Wire = "chat"): Promise<string[]> {
  const base = cleanBaseUrl(baseUrl);
  let r: Response;
  try {
    r = await f(base + "/models" + (wire === "anthropic" ? "?limit=1000" : ""), { headers: key ? authHeaders(key, wire === "anthropic") : {}, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new Error(`连不上 ${base}：${(e as Error).message}`);
  }
  const text = await r.text();
  let j: { data?: { id?: unknown }[]; models?: { id?: unknown; name?: unknown }[]; error?: { message?: string } } = {};
  try {
    j = JSON.parse(text);
  } catch {}
  if (!r.ok) throw new Error(friendly(r.status, j.error?.message ?? text.slice(0, 200), "服务商"));
  // Gemini's compatible endpoint lists "models/gemini-…"; requests take the short name too.
  const ids = (j.data ?? j.models ?? []).map((m) => String((m as { id?: unknown }).id ?? (m as { name?: unknown }).name ?? "").replace(/^models\//, "")).filter(Boolean);
  if (!ids.length) throw new Error("连上了，但没有返回模型列表；可以手动填写模型名");
  return [...new Set(ids)].sort();
}

/**
 * Checks that the provider's own search works with a tiny request (one search, a few hundred tokens,
 * on the user's key). "responses": a web_search_call must come back. "chat": the answer must name
 * today's date, which the model cannot know without searching.
 */
export async function probeSearch(p: Provider, model: string, key: string, f: typeof fetch = fetch, now = new Date()): Promise<{ ok: boolean; detail: string }> {
  const base = cleanBaseUrl(p.baseUrl);
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const ask = "请联网搜索今天的一条新闻，只回答新闻发生的日期（格式 YYYY-MM-DD）和标题。";
  try {
    if (p.search === "responses") {
      const r = await f(base + "/responses", { method: "POST", headers, body: JSON.stringify({ model, input: ask, tools: [{ type: "web_search" }], store: false, max_output_tokens: 2000 }), signal: AbortSignal.timeout(90_000) });
      const j = (await r.json().catch(() => ({}))) as { output?: { type?: string }[]; error?: { message?: string } };
      if (!r.ok) return { ok: false, detail: friendly(r.status, j.error?.message ?? "", p.name) };
      const n = (j.output ?? []).filter((o) => o.type === "web_search_call").length;
      return n ? { ok: true, detail: `搜索了 ${n} 次` } : { ok: false, detail: "请求成功，但模型没有搜索" };
    }
    if (p.search === "anthropic") {
      const r = await f(base + "/messages", { method: "POST", headers: { ...authHeaders(key, true), "Content-Type": "application/json" }, body: JSON.stringify({ model, max_tokens: 1500, messages: [{ role: "user", content: ask }], tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 2 }] }), signal: AbortSignal.timeout(90_000) });
      const j = (await r.json().catch(() => ({}))) as { content?: { type?: string; name?: string }[]; error?: { message?: string } };
      if (!r.ok) return { ok: false, detail: friendly(r.status, j.error?.message ?? "", p.name) };
      const n = (j.content ?? []).filter((b) => b.type === "server_tool_use" && b.name === "web_search").length;
      return n ? { ok: true, detail: `搜索了 ${n} 次` } : { ok: false, detail: "请求成功，但模型没有搜索" };
    }
    if (p.search === "chat") {
      const r = await f(base + "/chat/completions", { method: "POST", headers, body: JSON.stringify({ model, messages: [{ role: "user", content: ask }], enable_search: true, max_tokens: 2000 }), signal: AbortSignal.timeout(90_000) });
      const j = (await r.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
      if (!r.ok) return { ok: false, detail: friendly(r.status, j.error?.message ?? "", p.name) };
      const text = j.choices?.[0]?.message?.content ?? "";
      // Today or yesterday (Beijing time), in the usual spellings: 2026-12-05, 2026-12-5, 12月5日.
      const forms = (d: Date) => {
        const [y, m, dd] = new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10).split("-");
        return [`${y}-${m}-${dd}`, `${y}-${+m}-${+dd}`, `${+m}月${+dd}日`];
      };
      const recent = [...forms(now), ...forms(new Date(now.getTime() - 86400_000))];
      return recent.some((d) => text.includes(d))
        ? { ok: true, detail: "回答里有今天的日期" }
        : { ok: false, detail: "请求成功，但回答看不出联网（这个服务商可能会忽略 enable_search）" };
    }
    return { ok: false, detail: "没有选搜索方式" };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
}

// ── The user's own search API (Tavily), for models without a search of their own ───────
export const loadTavilyKey = (v: Vault = osVault) => v.get(TAVILY);
export function saveTavilyKey(key: string, v: Vault = osVault) {
  if (key.trim()) v.set(TAVILY, key.trim());
  else v.delete(TAVILY);
}

/** Tavily search + extract as a WebService (https://docs.tavily.com). */
export function tavilyService(key: string, f: typeof fetch = fetch): WebService {
  async function post<T>(p: string, body: unknown): Promise<T> {
    const r = await f("https://api.tavily.com" + p, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    const j = (await r.json().catch(() => ({}))) as T & { detail?: { error?: string } | string };
    if (!r.ok) throw new ApiError(r.status, friendly(r.status, typeof j.detail === "string" ? j.detail : (j.detail?.error ?? ""), "Tavily"));
    return j;
  }
  return {
    async search(query): Promise<WebHit[]> {
      const j = await post<{ results?: { title?: string; url?: string; content?: string }[] }>("/search", { query, max_results: 6 });
      return (j.results ?? []).map((x) => ({ title: x.title ?? "", url: x.url ?? "", snippet: (x.content ?? "").slice(0, 400) }));
    },
    async read(url): Promise<WebPage> {
      const j = await post<{ results?: { url?: string; raw_content?: string }[]; failed_results?: unknown[] }>("/extract", { urls: [url] });
      const page = j.results?.[0];
      if (!page) throw new Error("读不到这个网页");
      const content = page.raw_content ?? "";
      const max = 20_000;
      return { url: page.url ?? url, title: url, content: content.slice(0, max), truncated: content.length > max };
    },
  };
}

/**
 * New models since the last check (startup, docs/11): chat models the provider lists now that were
 * not in `known`. The first check of a provider without `known` only records, it reports nothing.
 */
export function newModels(p: Provider, listed: string[]): string[] {
  if (!p.known) return [];
  const known = new Set([...p.known, ...p.models]);
  return listed.filter((m) => !known.has(m) && !NON_CHAT.test(m));
}
