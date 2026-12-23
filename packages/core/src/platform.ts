/**
 * Tokenly platform client API (FTokenly docs/14): account summary, model catalog, and chat history
 * shared with the web Playground. Only works with keys issued by device login.
 */
import type { ModelInfo } from "./models.ts";

export type Me = { username: string; balance_usd: number; month_spend_usd: number };
/**
 * One message of a synced conversation. On a user message, `branches` holds the other versions of the
 * conversation from that message on (each a list starting with that user message), and `branch` is where
 * the shown version sits among all of them (docs/14). `incomplete`: the reply hit the output limit or was stopped.
 */
export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
  model?: string;
  error?: string;
  usage?: Record<string, unknown>;
  searches?: number;
  sources?: { title: string; url: string }[];
  incomplete?: "length" | "stopped";
  branches?: ChatMessage[][];
  branch?: number;
};
export type ChatSummary ={ id: string; title: string; model: string; updated_at: number };
export type Chat = ChatSummary & { system: string; messages: ChatMessage[] };

/** Tokenly's picture models (「创作」, docs/13): billed at Azure's token prices, about `typical_usd` a picture. */
export type TokenlyImageModel = { id: string; name: string; typical_usd?: number };
/** Tokenly's video models: USD per second by resolution, and the options /v1/videos takes. */
export type TokenlyVideoModel = {
  id: string;
  name: string;
  desc?: string;
  prices: Record<string, number>;
  audio_prices?: Record<string, number>;
  resolutions: string[];
  default_resolution: string;
  durations: number[];
  default_duration: number;
  max_seconds?: Record<string, number | null>;
  aspects: string[];
  audio: boolean;
  typical_seconds?: number | null;
};

export class PlatformError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function platform(site: string, key: string, f: typeof fetch = fetch) {
  const base = site.replace(/\/+$/, "");
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await f(base + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = (await r.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!r.ok) throw new PlatformError(r.status, j.error?.message ?? `请求失败（${r.status}）`);
    return j;
  }
  return {
    me: () => call<Me>("GET", "/api/client/me"),
    async models(): Promise<ModelInfo[]> {
      const j = await call<{
        web_search_price_per_1k?: number;
        web_tools_price_per_1k?: number;
        models: { id: string; name: string; wire: "responses" | "chat"; context: number; price: ModelInfo["price"]; web: boolean; web_mode?: "native" | "tools" | null }[];
      }>("GET", "/api/client/models");
      return j.models.map((m) => {
        // Older platforms send only `web` (GPT).
        const webMode = m.web_mode !== undefined ? m.web_mode : m.web ? "native" : null;
        const webPrice = webMode === "native" ? (j.web_search_price_per_1k ?? 14) : webMode === "tools" ? (j.web_tools_price_per_1k ?? 0) : undefined;
        return { id: m.id, name: m.name, wire: m.wire, context: m.context, price: m.price, web: m.web, webMode, webPrice };
      });
    },
    /** Picture and video models (older platforms send none). */
    async media(): Promise<{ images: TokenlyImageModel[]; videos: TokenlyVideoModel[] }> {
      const j = await call<{ images?: TokenlyImageModel[]; videos?: TokenlyVideoModel[] }>("GET", "/api/client/models");
      return { images: j.images ?? [], videos: j.videos ?? [] };
    },
    listChats: async () => (await call<{ chats: ChatSummary[] }>("GET", "/api/client/chats")).chats,
    createChat: async (title: string, model: string) => (await call<{ chat: ChatSummary }>("POST", "/api/client/chats", { title, model })).chat,
    getChat: async (id: string) => (await call<{ chat: Chat }>("GET", `/api/client/chats/${encodeURIComponent(id)}`)).chat,
    saveChat: (id: string, model: string, system: string, messages: ChatMessage[]) => call("PUT", `/api/client/chats/${encodeURIComponent(id)}`, { model, system, messages }),
    renameChat: (id: string, title: string) => call("PATCH", `/api/client/chats/${encodeURIComponent(id)}`, { title }),
    deleteChat: (id: string) => call("DELETE", `/api/client/chats/${encodeURIComponent(id)}`),
  };
}
export type Platform = ReturnType<typeof platform>;
