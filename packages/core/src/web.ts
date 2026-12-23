/**
 * One chat reply with web access, for desktop chat and `tokenly chat`.
 * - GPT ("native"): the platform's own web_search tool on /responses, as before.
 * - Other models ("tools"): they get two functions, web_search and read_page; the client runs them
 *   on Tokenly's web search service (/v1/web/search, /v1/web/read; FTokenly docs/24), with the same
 *   API key, and calls the model again with the results, up to MAX_ROUNDS rounds and MAX_CALLS
 *   searches / page reads. Every model round and every search is billed to that key.
 */
import { ApiError, friendly, runTurn, type Client, type Item, type StreamEvent, type ToolSpec, type TurnRequest, type TurnResult } from "./api.ts";
import { addUsage, ZERO_USAGE } from "./models.ts";
import { readsPages } from "./reader.ts";

const MAX_ROUNDS = 5;
const MAX_CALLS = 6;

export const WEB_TOOLS: ToolSpec[] = [
  {
    name: "web_search",
    description: "Search the web. Returns titles, URLs and short snippets of the top results. Use it for anything recent, factual or that you are not sure about.",
    parameters: { type: "object", properties: { query: { type: "string", description: "Search keywords, in the language most likely to find good pages" } }, required: ["query"] },
  },
  {
    name: "read_page",
    description: "Read the main text of a web page (for example a search result) when the snippets are not enough.",
    parameters: { type: "object", properties: { url: { type: "string", description: "Full http(s) URL" } }, required: ["url"] },
  },
];

/** read_page alone: for models that search by themselves but cannot open a given URL (reader.ts). */
export const READ_PAGE_TOOL: ToolSpec = WEB_TOOLS[1];

export type WebHit = { title: string; url: string; snippet: string };
export type WebPage = { url: string; title: string; content: string; truncated: boolean };
/** Tokenly's web search service; replaceable in tests. */
export type WebService = { search(query: string): Promise<WebHit[]>; read(url: string): Promise<WebPage> };

/** The web search service at the API's base URL (…/v1/web/*), with the caller's key. */
export function webService(c: Client): WebService {
  const f = c.fetch ?? fetch;
  async function post<T>(path: string, body: unknown): Promise<T> {
    const r = await f(c.baseUrl.replace(/\/+$/, "") + path, { method: "POST", headers: { Authorization: `Bearer ${c.key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!r.ok) throw new ApiError(r.status, friendly(r.status, j.error?.message ?? `请求失败（${r.status}）`));
    return j;
  }
  return {
    search: async (query) => (await post<{ results: WebHit[] }>("/web/search", { query, max_results: 6 })).results,
    read: (url) => post<WebPage>("/web/read", { url }),
  };
}

export type Source = { title: string; url: string };
export type WebTurnResult = TurnResult & { sources: Source[] };

/** Extra system text for tool search: today's date (models otherwise invent the year) and how to cite. */
export function webNote(now = new Date()) {
  const today = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
  return (
    `\n\n当前日期：${today}（北京时间）。你可以调用 web_search 搜索网页、read_page 读取网页全文。` +
    "需要最新信息或不确定的事实时先搜索，必要时读取一两个最相关的网页；搜索词不要自己编日期。" +
    "回答时用 Markdown 链接 [网站或标题](URL) 注明信息来源，只引用真的看过的结果。"
  );
}

/** For models with a built-in search: read_page opens a URL the user gives or a result worth reading in full. */
export function readNote() {
  return "\n\n你可以联网搜索；需要看某个网页的全文（用户给的链接，或搜索结果里最相关的一两个）时调用 read_page。回答时用 Markdown 链接注明来源。";
}

/** Whether a model can search the web in chat. */
export const canWebSearch = (m: { web?: boolean; webMode?: "native" | "tools" | null }) => m.webMode === "native" || m.webMode === "tools" || (m.webMode === undefined && !!m.web);

function webArgs(raw: string) {
  let a: { query?: unknown; url?: unknown } = {};
  try {
    a = JSON.parse(raw || "{}");
  } catch {}
  return { query: typeof a.query === "string" ? a.query.trim() : "", url: typeof a.url === "string" ? a.url.trim() : "" };
}

export const WEB_TOOL_NAMES = new Set(WEB_TOOLS.map((t) => t.name));

/** "the query" for a search, "读取 example.com/…" for a page read; null when the arguments are incomplete. */
export function webCallLabel(name: string, rawArgs: string): string | null {
  const { query, url } = webArgs(rawArgs);
  if (name === "web_search") return query || null;
  if (name === "read_page") return url ? `读取 ${url.replace(/^https?:\/\//, "").slice(0, 60)}` : null;
  return null;
}

/** Runs one web_search / read_page call on the service. Never throws: failures become text for the model. */
export async function runWebCall(svc: WebService, name: string, rawArgs: string): Promise<{ output: string; sources: Source[]; counted: boolean }> {
  const { query, url } = webArgs(rawArgs);
  if (name === "web_search" && query) {
    try {
      const hits = await svc.search(query);
      return {
        output: hits.length ? hits.map((h, n) => `[${n + 1}] ${h.title}\nURL: ${h.url}\n摘要: ${h.snippet}`).join("\n\n") : "没有搜到结果，换个关键词试试。",
        sources: hits.slice(0, 4).map((h) => ({ title: h.title, url: h.url })),
        counted: true,
      };
    } catch (e) {
      return { output: `搜索失败：${(e as Error).message}`, sources: [], counted: true };
    }
  }
  if (name === "read_page" && url) {
    try {
      const page = await svc.read(url);
      return { output: `${page.title}\nURL: ${page.url}\n\n${page.content}${page.truncated ? "\n…（后面的内容已省略）" : ""}`, sources: [{ title: page.title, url: page.url }], counted: true };
    } catch (e) {
      return { output: `读取失败：${(e as Error).message}`, sources: [], counted: true };
    }
  }
  return { output: "参数不完整：web_search 需要 query，read_page 需要 url。", sources: [], counted: false };
}

/** A reply that may search the web; `req.web` asks for it, models that cannot search answer without. */
export async function webTurn(c: Client, req: TurnRequest, on: (e: StreamEvent) => void, svc: WebService = webService(c)): Promise<WebTurnResult> {
  const m = req.model;
  // Own providers with a built-in search keep it and get read_page, read by the provider or on this computer (reader.ts).
  const readOnly = !!req.web && readsPages(m) && m.webMode !== "tools";
  if (!req.web || (m.webMode !== "tools" && !readOnly)) {
    const r = await runTurn(c, { ...req, web: !!req.web && canWebSearch(m) }, on);
    return { ...r, sources: [] };
  }
  const items: Item[] = [...req.items];
  const out: Item[] = [];
  let usage = ZERO_USAGE;
  let calls = 0;
  let truncated = false;
  const sources = new Map<string, Source>();
  const add = (title: string, url: string) => {
    if (!sources.has(url) && sources.size < 12) sources.set(url, { title: title.slice(0, 200), url });
  };
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const last = round === MAX_ROUNDS - 1 || calls >= MAX_CALLS;
    const r = await runTurn(c, { ...req, web: readOnly, system: req.system + (readOnly ? readNote() : webNote()) + (last ? "\n\n搜索次数已用完，请直接根据已有信息回答。" : ""), items, tools: readOnly ? [READ_PAGE_TOOL] : WEB_TOOLS }, on);
    usage = addUsage(usage, r.usage);
    truncated = !!r.truncated;
    items.push(...r.items);
    out.push(...r.items);
    const toolCalls = r.items.filter((i): i is Extract<Item, { type: "tool_call" }> => i.type === "tool_call");
    if (!toolCalls.length) break;
    for (const t of toolCalls) {
      let output: string;
      if (calls >= MAX_CALLS || last) output = "本次回答的搜索次数已用完，请根据已有信息回答。";
      else {
        const label = webCallLabel(t.name, t.args);
        if (label) on({ type: "searching", query: label });
        const r = await runWebCall(svc, t.name, t.args);
        if (r.counted) calls++;
        r.sources.forEach((h) => add(h.title, h.url));
        output = r.output;
      }
      const res: Item = { type: "tool_result", id: t.id, output };
      items.push(res);
      out.push(res);
    }
    if (last) {
      // The model asked for more after the limit: one more answer-only call.
      const f = await runTurn(c, { ...req, web: false, system: req.system + (readOnly ? readNote() : webNote()) + "\n\n搜索次数已用完，请直接根据已有信息回答，不要再调用工具。", items, tools: readOnly ? [READ_PAGE_TOOL] : WEB_TOOLS }, on);
      usage = addUsage(usage, f.usage);
      truncated = !!f.truncated;
      out.push(...f.items.filter((i) => i.type !== "tool_call"));
      break;
    }
  }
  return { items: out, usage, searches: calls, sources: [...sources.values()], ...(truncated ? { truncated } : {}) };
}
