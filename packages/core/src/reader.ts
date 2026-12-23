/**
 * Reading one web page for models whose own search cannot open a given URL (docs/11 §web, 2026-12-08):
 * - Qwen / 百炼 (DashScope, Token Plan): the provider's free `web_extractor` tool on /responses fetches the page on
 *   their side and returns its useful text;
 * - otherwise, or when that fails: the page is fetched here, on the user's computer, and its main text extracted.
 * Local reads only go to public http(s) addresses (never localhost or the local network) and are size and time limited.
 */
import dns from "node:dns/promises";
import net from "node:net";
import type { Client } from "./api.ts";
import type { ModelInfo } from "./models.ts";
import type { WebPage, WebService } from "./web.ts";

const MAX_BYTES = 3 * 1024 * 1024;
const MAX_TEXT = 20_000;
const TIMEOUT_MS = 20_000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 TokenlyStudio";

/** Whether an address is on this computer or the local network (not for a model to open). */
export function privateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateAddress(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

async function checkUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("不是有效的网址");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("只能读取 http / https 网页");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal|.*\.lan)$/i.test(host)) throw new Error("不能读取本机或局域网地址");
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw new Error(`找不到网站 ${host}`); })).map((x) => x.address);
  if (ips.some(privateAddress)) throw new Error("不能读取本机或局域网地址");
  return u;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", mdash: "—", ndash: "–", hellip: "…", ldquo: "“", rdquo: "”", lsquo: "‘", rsquo: "’", yen: "¥", copy: "©", reg: "®", trade: "™", times: "×", divide: "÷", deg: "°", laquo: "«", raquo: "»" };
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** The readable text of an HTML page: title, then the main content (article / main when there is one) as lines. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "").replace(/\s+/g, " ").trim());
  let body = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|form|select|button)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<(head)\b[\s\S]*?<\/head>/gi, "");
  // Prefer the article: the biggest <article> or <main>, else the body without page furniture.
  const blocks = [...body.matchAll(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map((m) => m[2]).sort((a, b) => b.length - a.length);
  if (blocks[0] && blocks[0].replace(/<[^>]+>/g, "").trim().length > 400) body = blocks[0];
  else body = body.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, "");
  const text = decode(
    body
      .replace(/<(h[1-6])\b[^>]*>/gi, "\n\n## ")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<(td|th)\b[^>]*>/gi, " | ")
      .replace(/<(br|hr)\b[^>]*>/gi, "\n")
      .replace(/<\/(p|div|section|h[1-6]|tr|table|ul|ol|blockquote|pre|dd|dt)>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .split("\n")
    .map((l) => l.replace(/[ \t 　]+/g, " ").trim())
    .filter((l, i, a) => l || (i > 0 && a[i - 1]))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

/** Fetches a public page from this computer and returns its main text. */
export async function localRead(raw: string, f: typeof fetch = fetch): Promise<WebPage> {
  let u = await checkUrl(raw);
  let r: Response | null = null;
  // Follow redirects by hand, so every hop is checked.
  for (let hop = 0; hop < 5; hop++) {
    r = await f(u, { redirect: "manual", headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const loc = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
    if (!loc) break;
    u = await checkUrl(new URL(loc, u).toString());
  }
  if (!r || !r.ok) throw new Error(`网页打不开（${r?.status ?? "无响应"}）`);
  const type = r.headers.get("content-type") ?? "";
  if (!/text\/|html|xml|json/i.test(type)) throw new Error(`不是网页（${type.split(";")[0] || "未知类型"}）`);
  // Read at most MAX_BYTES.
  const reader = r.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (reader)
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
      if (size > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  const bytes = Buffer.concat(chunks);
  const charset = type.match(/charset=([\w-]+)/i)?.[1] ?? bytes.subarray(0, 2048).toString("latin1").match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ?? "utf-8";
  let html: string;
  try {
    html = new TextDecoder(charset.toLowerCase() === "gb2312" ? "gbk" : charset).decode(bytes);
  } catch {
    html = new TextDecoder("utf-8").decode(bytes);
  }
  const { title, text } = /html|xml/i.test(type) ? htmlToText(html) : { title: u.hostname, text: html.trim() };
  if (text.length < 40) throw new Error("网页没有可读的正文（可能需要登录，或内容由脚本生成）");
  return { url: u.toString(), title: title || u.hostname, content: text.slice(0, MAX_TEXT), truncated: text.length > MAX_TEXT };
}

/** Qwen / 百炼 endpoints, whose /responses offers the free web_extractor tool. */
export const hasProviderExtractor = (baseUrl: string) => /dashscope|maas\.aliyuncs\.com|qianwenaiapi\.com/i.test(baseUrl);

/** The provider fetches the page (web_extractor on /responses) and returns what it found; one small model call. */
export async function providerRead(c: Client, model: string, url: string): Promise<WebPage> {
  const f = c.fetch ?? fetch;
  const r = await f(c.baseUrl.replace(/\/+$/, "") + "/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${c.key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      input: `读取这个网页：${url}\n尽量完整地给出它的正文内容（保留数字、日期、名称、表格），不要评论。`,
      tools: [{ type: "web_search" }, { type: "web_extractor" }],
      enable_thinking: true,
      max_output_tokens: 4000,
    }),
    signal: AbortSignal.timeout(90_000),
  });
  const j = (await r.json().catch(() => ({}))) as { error?: { message?: string }; output?: { type: string; output?: string; urls?: string[]; content?: { text?: string }[] }[]; output_text?: string };
  if (!r.ok || j.error) throw new Error(j.error?.message ?? `服务商抓取失败（${r.status}）`);
  const call = (j.output ?? []).find((o) => o.type === "web_extractor_call");
  if (!call) throw new Error("服务商没有抓取这个网页");
  const said = j.output_text ?? (j.output ?? []).filter((o) => o.type === "message").map((o) => (o.content ?? []).map((x) => x.text ?? "").join("")).join("\n");
  const content = [String(call.output ?? "").trim(), said.trim()].filter(Boolean).join("\n\n---\n");
  if (content.length < 40) throw new Error("服务商没有读到正文");
  return { url, title: url.replace(/^https?:\/\//, "").slice(0, 80), content: content.slice(0, MAX_TEXT), truncated: content.length > MAX_TEXT };
}

/** Whether a model reads pages with read_page next to its own search (own providers with a built-in search). */
export const readsPages = (m: Pick<ModelInfo, "provider" | "webMode">) => !!m.provider && m.webMode === "native";

/**
 * read_page for one own-provider model: this computer first (about half a second, the whole text, free); when that
 * fails (login walls, pages built by scripts, sites that refuse us) the provider's extractor, when it has one
 * (measured 2026-12-08: about 30 s a page, as it thinks first).
 */
export function pageReader(c: Client, m: Pick<ModelInfo, "upstream" | "id">, f: typeof fetch = fetch): WebService {
  return {
    search: async () => {
      throw new Error("这个模型用服务商自带的搜索");
    },
    read: async (url) => {
      try {
        return await localRead(url, f);
      } catch (e) {
        if (!hasProviderExtractor(c.baseUrl) || /不能读取本机|有效的网址|http \/ https/.test((e as Error).message)) throw e;
        try {
          return await providerRead(c, m.upstream ?? m.id, url);
        } catch {
          throw e; // the local reason says more
        }
      }
    },
  };
}
