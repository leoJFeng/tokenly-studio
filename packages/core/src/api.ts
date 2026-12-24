/**
 * Streaming client for the Tokenly API (OpenAI-compatible, https://viptokenly.com/v1).
 * GPT models speak /responses, the others /chat/completions (docs/01); both are mapped to one
 * internal conversation format so the agent loop does not care which one a model uses.
 * The platform forces store=false, so every request carries the whole conversation.
 */
import { randomUUID } from "node:crypto";
import { planError } from "./chatgpt.ts";
import type { ModelInfo, Usage } from "./models.ts";

export type Item =
  /** `images`: pictures sent with the message (base64), for models that can see them (office read_image, docs/18). */
  | { type: "user"; text: string; images?: ImagePart[] }
  | { type: "assistant"; text: string }
  | { type: "tool_call"; id: string; name: string; args: string }
  | { type: "tool_result"; id: string; output: string }
  /**
   * Model reasoning to send back next turn: a Responses item (encrypted) or DeepSeek-style text.
   * `by`: the provider id that produced it (absent = Tokenly); it is only sent back to that provider.
   */
  | { type: "reasoning"; raw?: unknown; text?: string; by?: string }
  /** Summary of compacted earlier work (sent as a user message). */
  | { type: "summary"; text: string };

export type ImagePart = { mime: string; data: string };
const dataUrlOf = (im: ImagePart) => `data:${im.mime};base64,${im.data}`;

export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown> };
export type TurnRequest = {
  model: ModelInfo;
  system: string;
  items: Item[];
  tools?: ToolSpec[];
  web?: boolean;
  maxOutput?: number;
  signal?: AbortSignal;
  /**
   * Same value for every request of one session (the session id): OpenAI / Azure route requests with the same
   * prompt_cache_key to the same cache, so fewer of them miss it (docs/16 §6). Sent to Tokenly only.
   */
  cacheKey?: string;
};
export type StreamEvent =
  | { type: "text"; delta: string }
  | { type: "searching"; query?: string }
  | { type: "tool_call"; id: string; name: string; args: string };
/** `truncated`: the reply stopped at the output limit (a 「继续」 can pick it up). */
export type TurnResult = { items: Item[]; usage: Usage; searches: number; truncated?: boolean };

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Client = {
  baseUrl: string;
  key: string;
  fetch?: typeof fetch;
  /** Extra request headers (the coding agent sends X-Tokenly-Web: client, FTokenly docs/26). */
  headers?: Record<string, string>;
  /** The user's own provider (docs/11): its name for error messages. Absent = Tokenly. */
  provider?: string;
  /**
   * A key that changes (ChatGPT 订阅, docs/24): asked before every request instead of `key`;
   * `force` after a 401, to get a new one.
   */
  token?: (force?: boolean) => Promise<string>;
  /** ChatGPT plan usage (docs/24): /responses without the fields that route rejects; its own error texts. */
  plan?: boolean;
};

const RETRY = new Set([408, 429, 500, 502, 503, 504]);

const NET_CODES = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED/;
/**
 * The connection itself failed or broke mid-answer (Node's "fetch failed", a reset socket, a stream cut off
 * with "terminated"), as opposed to an HTTP error the server sent. Worth trying again (docs/16 §5).
 */
export function isNetworkError(e: unknown): boolean {
  if (!(e instanceof Error) || e instanceof ApiError || e.name === "AbortError") return false;
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const text = `${e.message} ${(e as { code?: string }).code ?? ""} ${cause?.code ?? ""} ${cause?.message ?? ""}`;
  return /fetch failed|terminated|other side closed|socket hang up|network/i.test(text) || NET_CODES.test(text);
}

/** "fetch failed" says little: add the cause Node gives (e.g. ECONNRESET, ETIMEDOUT). */
export function networkDetail(e: unknown): string {
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  const cause = err.cause?.code ?? err.cause?.message;
  return [err.message, cause].filter(Boolean).join("：");
}
async function post(c: Client, path: string, body: unknown, signal?: AbortSignal) {
  const f = c.fetch ?? fetch;
  let renewed = false;
  for (let attempt = 0; ; attempt++) {
    const key = c.token ? await c.token() : c.key;
    const r = await f(c.baseUrl.replace(/\/+$/, "") + path, {
      method: "POST",
      headers: { ...c.headers, ...authHeaders(key, path === "/messages"), "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
      signal,
    });
    if (r.ok && r.body) return r;
    const text = await r.text().catch(() => "");
    let msg = text.slice(0, 300);
    let code: string | undefined;
    try {
      const j = JSON.parse(text);
      msg = j.error?.message ?? j.message ?? (typeof j.detail === "string" ? j.detail : msg);
      code = typeof j.error?.code === "string" ? j.error.code : undefined;
    } catch {}
    // A token that expired early or was rotated elsewhere: one new token, then the same request again.
    if (r.status === 401 && c.token && !renewed) {
      renewed = true;
      await c.token(true);
      continue;
    }
    // Plan usage: a used-up allowance does not come back in seconds, so no retry (docs/24).
    const final = c.plan && code === "subscription_sharing_usage_limit_exceeded";
    if (RETRY.has(r.status) && attempt < 3 && !signal?.aborted && !final) {
      await new Promise((res) => setTimeout(res, 1000 * 2 ** attempt));
      continue;
    }
    throw new ApiError(r.status, c.plan ? planError(r.status, code, msg) : friendly(r.status, msg, c.provider));
  }
}

/** Bearer for OpenAI-style APIs; x-api-key + version for Anthropic's /v1/messages. */
export const authHeaders = (key: string, anthropic = false): Record<string, string> =>
  anthropic ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : key ? { Authorization: `Bearer ${key}` } : {};

export function friendly(status: number, msg: string, provider?: string) {
  if (provider) {
    // The user's own key: never point them at Tokenly's balance.
    if (status === 401 || status === 403 && /key|auth|permission|权限/i.test(msg)) return `${provider} 的 key 无效或没有权限：${msg}`.trim();
    if (/insufficient_quota|quota|余额|额度|balance|credit/i.test(msg) && (status === 429 || status === 402 || status === 403)) return `${provider} 的额度或余额已用完：${msg}`.trim();
    if (status === 429) return `${provider} 请求太频繁，请稍后再试`;
    return `${provider}：${status} ${msg}`.trim();
  }
  if (status === 401) return "key 无效或已被吊销，请重新登录（tokenly login）";
  if (status === 403 && /quota|余额|insufficient/i.test(msg)) return "余额不足，请到 viptokenly.com 增加余额";
  if (status === 429) return "请求太频繁，请稍后再试";
  return `${status} ${msg}`.trim();
}

/** Server-sent events: yields each `data:` payload parsed as JSON. */
async function* sse(r: Response): AsyncGenerator<Record<string, unknown>> {
  const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        yield JSON.parse(data);
      } catch {}
    }
  }
}

/**
 * Every API rejects a conversation where a tool call and its result are not paired, and a saved one would then fail
 * forever (docs/31). Results without a call are dropped; a call without a result (stopped or failed midway) gets one,
 * right after its step. A valid conversation comes back unchanged. Matched by position: ids may repeat between steps.
 */
export function pairToolItems(items: Item[]): Item[] {
  const out: Item[] = [];
  let open: string[] = []; // calls of the current step still without a result
  const close = (from: number) => {
    for (const id of open) {
      let found: Item | undefined;
      for (let j = from; j < items.length && !found; j++) {
        const it = items[j];
        if (it.type === "tool_call" && it.id === id) break;
        if (it.type === "tool_result" && it.id === id) found = it;
      }
      out.push(found ?? { type: "tool_result", id, output: "（已中止）" });
    }
    open = [];
  };
  for (const [i, it] of items.entries()) {
    if (it.type === "tool_result") {
      const at = open.indexOf(it.id);
      if (at < 0) continue;
      open.splice(at, 1);
    } else if (it.type === "user" || it.type === "summary" || items[i - 1]?.type === "tool_result") close(i);
    if (it.type === "tool_call") open.push(it.id);
    out.push(it);
  }
  close(items.length);
  return out;
}

export async function runTurn(c: Client, req: TurnRequest, on: (e: StreamEvent) => void): Promise<TurnResult> {
  // Reasoning only goes back to the provider that wrote it (another one cannot read it, docs/11).
  const by = req.model.provider?.id;
  const r = { ...req, items: pairToolItems(req.items).filter((i) => i.type !== "reasoning" || i.by === by) };
  const out = await (req.model.wire === "responses" ? responsesTurn(c, r, on) : req.model.wire === "anthropic" ? anthropicTurn(c, r, on) : chatTurn(c, r, on));
  if (by) for (const i of out.items) if (i.type === "reasoning") i.by = by;
  return out;
}
/** For providers that send calls without an id: unique in the whole session, not just in this step. */
const newCallId = () => `call_${randomUUID().replace(/-/g, "")}`;
/** The model name the upstream API knows. */
const upstream = (m: ModelInfo) => m.upstream ?? m.id;
/** A provider-reported price in a usage object, when there is one (OpenRouter: usage.cost). */
const reportedCost = (u: Record<string, unknown>) => (typeof u.cost === "number" && Number.isFinite(u.cost) ? { cost: u.cost } : {});

/** Sends a request; when the upstream rejects one of the optional cache fields (400 naming it), once more without them. */
async function postCacheable(c: Client, path: string, body: Record<string, unknown>, signal: AbortSignal | undefined, strip: (b: Record<string, unknown>) => boolean) {
  try {
    return await post(c, path, body, signal);
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 400 && /prompt_cache_key|cache_control|unrecognized|unknown (field|parameter)|extra (fields|inputs|parameters)/i.test(e.message) && strip(body))) throw e;
    return post(c, path, body, signal);
  }
}
const dropCacheKey = (b: Record<string, unknown>) => "prompt_cache_key" in b && delete b.prompt_cache_key;

// ── /responses ─────────────────────────────────────────────────────
function toResponsesInput(items: Item[]) {
  const out: unknown[] = [];
  for (const it of items) {
    if (it.type === "user") out.push({ role: "user", content: it.images?.length ? [{ type: "input_text", text: it.text }, ...it.images.map((im) => ({ type: "input_image", image_url: dataUrlOf(im) }))] : it.text });
    else if (it.type === "summary") out.push({ role: "user", content: `Summary of the earlier part of this session:\n${it.text}` });
    else if (it.type === "assistant") out.push({ role: "assistant", content: it.text });
    else if (it.type === "tool_call") out.push({ type: "function_call", call_id: it.id, name: it.name, arguments: it.args });
    else if (it.type === "tool_result") out.push({ type: "function_call_output", call_id: it.id, output: it.output });
    else if (it.type === "reasoning" && it.raw) out.push(it.raw);
  }
  return out;
}

async function responsesTurn(c: Client, req: TurnRequest, on: (e: StreamEvent) => void): Promise<TurnResult> {
  const tools: unknown[] = (req.tools ?? []).map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false }));
  if (req.web) tools.push({ type: "web_search" });
  const body: Record<string, unknown> = {
    model: upstream(req.model),
    instructions: req.system,
    input: toResponsesInput(req.items),
    stream: true,
    store: false,
    include: ["reasoning.encrypted_content"],
    max_output_tokens: req.maxOutput ?? 16_000,
  };
  if (tools.length) body.tools = tools;
  if (req.cacheKey && !req.model.provider) body.prompt_cache_key = req.cacheKey;
  // ChatGPT plan usage rejects max_output_tokens (docs/24); the reply is capped by the plan instead.
  if (c.plan) delete body.max_output_tokens;
  const r = await postCacheable(c, "/responses", body, req.signal, dropCacheKey);
  const items: Item[] = [];
  let usage: Usage = { input: 0, cached: 0, output: 0 };
  let searches = 0;
  let truncated = false;
  for await (const e of sse(r)) {
    const t = e.type as string;
    if (t === "response.output_text.delta") on({ type: "text", delta: String(e.delta ?? "") });
    else if (t === "response.output_item.added" && (e.item as { type?: string })?.type === "web_search_call") on({ type: "searching" });
    else if (t === "response.output_item.done") {
      const it = e.item as Record<string, unknown>;
      if (it.type === "function_call") {
        const call = { type: "tool_call" as const, id: String(it.call_id), name: String(it.name), args: String(it.arguments ?? "{}") };
        items.push(call);
        on(call);
      } else if (it.type === "message") {
        const text = ((it.content as { type: string; text?: string }[]) ?? []).filter((p) => p.type === "output_text").map((p) => p.text ?? "").join("");
        if (text) items.push({ type: "assistant", text });
      } else if (it.type === "reasoning" && it.encrypted_content) items.push({ type: "reasoning", raw: it });
      else if (it.type === "web_search_call") searches++;
    } else if (t === "response.completed" || t === "response.incomplete") {
      if (t === "response.incomplete" && (e.response as { incomplete_details?: { reason?: string } })?.incomplete_details?.reason === "max_output_tokens") truncated = true;
      const u = (e.response as { usage?: Record<string, unknown> })?.usage ?? {};
      usage = {
        input: Number(u.input_tokens ?? 0),
        cached: Number((u.input_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0),
        output: Number(u.output_tokens ?? 0),
        ...reportedCost(u),
      };
    } else if (t === "response.failed" || t === "error") {
      const err = (e.response as { error?: { message?: string } })?.error ?? (e as { error?: { message?: string } }).error ?? e;
      const { message, code } = err as { message?: string; code?: string };
      throw new ApiError(502, c.plan ? planError(502, code, String(message ?? "")) : String(message ?? "上游返回错误"));
    }
  }
  return { items, usage, searches, ...(truncated ? { truncated } : {}) };
}

// ── /chat/completions ──────────────────────────────────────────────
type ChatMsg = { role: string; content: string | unknown[]; tool_calls?: unknown[]; tool_call_id?: string; reasoning_content?: string };
function toChatMessages(system: string, items: Item[]) {
  const out: ChatMsg[] = [{ role: "system", content: system }];
  let open: ChatMsg | null = null; // assistant message that tool calls attach to
  let reasoning = "";
  for (const it of items) {
    if (it.type === "reasoning") {
      reasoning += it.text ?? "";
      continue;
    }
    if (it.type === "assistant" || it.type === "tool_call") {
      if (!open) {
        open = { role: "assistant", content: "" };
        if (reasoning) open.reasoning_content = reasoning;
        out.push(open);
      }
      if (it.type === "assistant") open.content = (open.content as string) + it.text;
      else (open.tool_calls ??= []).push({ id: it.id, type: "function", function: { name: it.name, arguments: it.args } });
      continue;
    }
    open = null;
    reasoning = "";
    if (it.type === "user") out.push({ role: "user", content: it.images?.length ? [{ type: "text", text: it.text }, ...it.images.map((im) => ({ type: "image_url", image_url: { url: dataUrlOf(im) } }))] : it.text });
    else if (it.type === "summary") out.push({ role: "user", content: `Summary of the earlier part of this session:\n${it.text}` });
    else if (it.type === "tool_result") out.push({ role: "tool", tool_call_id: it.id, content: it.output });
  }
  return out;
}

async function chatTurn(c: Client, req: TurnRequest, on: (e: StreamEvent) => void): Promise<TurnResult> {
  const body: Record<string, unknown> = {
    model: upstream(req.model),
    messages: toChatMessages(req.system, req.items),
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: req.maxOutput ?? 16_000,
  };
  // An own provider whose search is a chat parameter (Qwen / DashScope enable_search, docs/11).
  if (req.web && req.model.provider && req.model.webMode === "native") body.enable_search = true;
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ type: "function", function: t }));
  if (req.cacheKey && !req.model.provider) body.prompt_cache_key = req.cacheKey;
  let r: Response;
  try {
    r = await postCacheable(c, "/chat/completions", body, req.signal, dropCacheKey);
  } catch (e) {
    // Own providers differ: some cap max_tokens lower (DeepSeek 8K) or reject stream_options. Retry once without them.
    if (!(c.provider && e instanceof ApiError && e.status === 400 && /max_tokens|max_completion|maximum|stream_options|include_usage/i.test(e.message))) throw e;
    delete body.max_tokens;
    delete body.stream_options;
    r = await post(c, "/chat/completions", body, req.signal);
  }
  let text = "", reasoning = "";
  let truncated = false;
  const calls: { id: string; name: string; args: string }[] = [];
  let usage: Usage = { input: 0, cached: 0, output: 0 };
  for await (const e of sse(r)) {
    if ((e as { error?: { message?: string } }).error) throw new ApiError(502, String((e as { error: { message?: string } }).error.message ?? "上游返回错误"));
    const u = e.usage as Record<string, unknown> | undefined;
    if (u) usage = { input: Number(u.prompt_tokens ?? 0), cached: Number((u.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0), output: Number(u.completion_tokens ?? 0), ...reportedCost(u) };
    const choice = (e.choices as { delta?: Record<string, unknown>; finish_reason?: string }[] | undefined)?.[0];
    if (choice?.finish_reason === "length") truncated = true;
    const d = choice?.delta;
    if (!d) continue;
    if (typeof d.content === "string" && d.content) {
      text += d.content;
      on({ type: "text", delta: d.content });
    }
    if (typeof d.reasoning_content === "string") reasoning += d.reasoning_content;
    for (const tc of (d.tool_calls as { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] | undefined) ?? []) {
      const i = tc.index ?? calls.length;
      calls[i] ??= { id: "", name: "", args: "" };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) calls[i].args += tc.function.arguments;
    }
  }
  const items: Item[] = [];
  if (reasoning) items.push({ type: "reasoning", text: reasoning });
  if (text) items.push({ type: "assistant", text });
  for (const call of calls) {
    if (!call) continue;
    const item = { type: "tool_call" as const, id: call.id || newCallId(), name: call.name, args: call.args || "{}" };
    items.push(item);
    on(item);
  }
  return { items, usage, searches: 0, ...(truncated ? { truncated } : {}) };
}

// ── /messages (Anthropic, and the many platforms that copy it; docs/11) ─────────
type Block = Record<string, unknown>;
function toAnthropicMessages(items: Item[]) {
  const out: { role: "user" | "assistant"; content: Block[] }[] = [];
  const push = (role: "user" | "assistant", block: Block) => {
    const last = out[out.length - 1];
    if (last?.role === role) last.content.push(block);
    else out.push({ role, content: [block] });
  };
  for (const it of items) {
    if (it.type === "user") {
      for (const im of it.images ?? []) push("user", { type: "image", source: { type: "base64", media_type: im.mime, data: im.data } });
      push("user", { type: "text", text: it.text || " " });
    }
    else if (it.type === "summary") push("user", { type: "text", text: `Summary of the earlier part of this session:\n${it.text}` });
    else if (it.type === "assistant") it.text && push("assistant", { type: "text", text: it.text });
    else if (it.type === "reasoning" && it.raw) push("assistant", it.raw as Block);
    else if (it.type === "tool_call") {
      let input: unknown = {};
      try {
        input = JSON.parse(it.args || "{}");
      } catch {}
      push("assistant", { type: "tool_use", id: it.id, name: it.name, input });
    } else if (it.type === "tool_result") push("user", { type: "tool_result", tool_use_id: it.id, content: it.output || " " });
  }
  // The conversation must start with the user.
  if (out[0]?.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "（继续）" }] });
  return out;
}

async function anthropicTurn(c: Client, req: TurnRequest, on: (e: StreamEvent) => void): Promise<TurnResult> {
  const tools: unknown[] = (req.tools ?? []).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  // Anthropic's own server-side search (docs/11).
  if (req.web && req.model.webMode === "native") tools.push({ type: "web_search_20250305", name: "web_search", max_uses: 5 });
  const messages = toAnthropicMessages(req.items);
  // Anthropic caches only up to blocks marked cache_control (docs/16 §6): one on the system prompt (covers the tools
  // before it) and one on the newest block, so each step reads what the step before wrote.
  const ephemeral = { type: "ephemeral" };
  const last = messages[messages.length - 1]?.content.at(-1);
  const markLast = !!last && ["text", "tool_result", "tool_use", "image"].includes(String(last.type));
  if (markLast) last!.cache_control = ephemeral;
  const body: Record<string, unknown> = {
    model: upstream(req.model),
    system: req.system ? [{ type: "text", text: req.system, cache_control: ephemeral }] : undefined,
    messages,
    max_tokens: req.maxOutput ?? 16_000,
    stream: true,
  };
  if (tools.length) body.tools = tools;
  // A compatible platform that does not take cache_control: plain system text, no marks.
  const unmark = (b: Record<string, unknown>) => {
    if (!Array.isArray(b.system)) return false;
    b.system = req.system;
    if (markLast) delete last!.cache_control;
    return true;
  };
  let r: Response;
  try {
    r = await postCacheable(c, "/messages", body, req.signal, unmark);
  } catch (e) {
    // Smaller output caps on some models / compatible platforms: retry once with a safe value.
    if (!(e instanceof ApiError && e.status === 400 && /max_tokens/i.test(e.message))) throw e;
    body.max_tokens = 8192;
    r = await post(c, "/messages", body, req.signal);
  }
  const items: Item[] = [];
  const blocks = new Map<number, { type: string; id?: string; name?: string; text: string; json: string; signature?: string; data?: string }>();
  let usage: Usage = { input: 0, cached: 0, output: 0 };
  let searches = 0;
  let truncated = false;
  let text = "";
  for await (const e of sse(r)) {
    const t = e.type as string;
    if (t === "message_start") {
      const u = ((e.message as { usage?: Record<string, number> })?.usage ?? {}) as Record<string, number>;
      const cached = Number(u.cache_read_input_tokens ?? 0);
      usage = { input: Number(u.input_tokens ?? 0) + cached + Number(u.cache_creation_input_tokens ?? 0), cached, output: Number(u.output_tokens ?? 0) };
    } else if (t === "content_block_start") {
      const b = e.content_block as { type: string; id?: string; name?: string; text?: string; data?: string };
      blocks.set(Number(e.index), { type: b.type, id: b.id, name: b.name, text: b.text ?? "", json: "", data: b.data });
      if (b.type === "server_tool_use" && b.name === "web_search") {
        searches++;
        on({ type: "searching" });
      }
    } else if (t === "content_block_delta") {
      const b = blocks.get(Number(e.index));
      const d = e.delta as { type: string; text?: string; partial_json?: string; thinking?: string; signature?: string };
      if (!b) continue;
      if (d.type === "text_delta" && d.text) {
        b.text += d.text;
        on({ type: "text", delta: d.text });
      } else if (d.type === "input_json_delta") b.json += d.partial_json ?? "";
      else if (d.type === "thinking_delta") b.text += d.thinking ?? "";
      else if (d.type === "signature_delta") b.signature = (b.signature ?? "") + (d.signature ?? "");
    } else if (t === "content_block_stop") {
      const b = blocks.get(Number(e.index));
      if (!b) continue;
      if (b.type === "text") text += b.text;
      else if (b.type === "tool_use") {
        const call = { type: "tool_call" as const, id: b.id || newCallId(), name: b.name ?? "", args: b.json || "{}" };
        items.push(call);
        on(call);
      } else if (b.type === "thinking" && b.signature) items.push({ type: "reasoning", raw: { type: "thinking", thinking: b.text, signature: b.signature } });
      else if (b.type === "redacted_thinking" && b.data) items.push({ type: "reasoning", raw: { type: "redacted_thinking", data: b.data } });
    } else if (t === "message_delta") {
      if ((e.delta as { stop_reason?: string } | undefined)?.stop_reason === "max_tokens") truncated = true;
      const u = (e.usage ?? {}) as Record<string, number>;
      if (u.output_tokens !== undefined) usage = { ...usage, output: Number(u.output_tokens) };
    } else if (t === "error") {
      throw new ApiError(502, String((e.error as { message?: string })?.message ?? "上游返回错误"));
    }
  }
  // Thinking first (Anthropic wants it back at the start of the turn), then text, then the tool calls.
  const ordered: Item[] = [...items.filter((i) => i.type === "reasoning"), ...(text ? [{ type: "assistant" as const, text }] : []), ...items.filter((i) => i.type !== "reasoning")];
  return { items: ordered, usage, searches, ...(truncated ? { truncated } : {}) };
}
