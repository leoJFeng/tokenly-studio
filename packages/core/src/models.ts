/**
 * Model catalog: which API shape each model speaks, its context window, and its price.
 * A built-in snapshot of the Tokenly platform catalog (FTokenly config/models.json, 2026-11-10);
 * later replaced at runtime by GET /api/client/models.
 */
export type Wire = "responses" | "chat" | "anthropic";
export type ModelInfo = {
  id: string;
  name: string;
  wire: Wire;
  /** Input tokens the model accepts per request. */
  context: number;
  /** USD per 1M tokens: input, cached input, output. */
  price: { in: number; cached: number; out: number };
  /** Can use the platform's web_search tool (GPT family). */
  web?: boolean;
  /**
   * How the model searches the web: "native" (GPT, Responses web_search) or "tools" (our
   * web_search / read_page functions, run through the platform's /v1/web/*; FTokenly docs/24).
   */
  webMode?: "native" | "tools" | null;
  /** USD per 1,000 searches for this model. */
  webPrice?: number;
  /** Who runs (and bills) the search, for own-key models: the provider, "Tokenly" or "Tavily". */
  webBy?: string;
  /** Good default for the coding agent. */
  agent?: boolean;
  /**
   * A model on the user's own provider (bring your own key, docs/11). Absent = Tokenly.
   * Such models are never priced by Tokenly: the apps show their tokens, not dollars.
   */
  provider?: { id: string; name: string };
  /** Model name sent upstream when `id` is a provider ref ("<providerId>::<model>"). */
  upstream?: string;
};

// Azure bills the long-context tier above 272K input tokens; models without a published window are kept under it.
const STD = 272_000;
export const BUILTIN_MODELS: ModelInfo[] = [
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol", wire: "responses", context: STD, price: { in: 2, cached: 0.1, out: 10 }, web: true, webMode: "native", webPrice: 14, agent: true },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra", wire: "responses", context: STD, price: { in: 1, cached: 0.05, out: 5 }, web: true, webMode: "native", webPrice: 14, agent: true },
  { id: "gpt-6-astra", name: "GPT-6 Astra", wire: "responses", context: 1_050_000, price: { in: 10, cached: 1, out: 50 }, web: true, webMode: "native", webPrice: 14 },
  { id: "gpt-6-luna", name: "GPT-6 Luna", wire: "responses", context: STD, price: { in: 0.1, cached: 0.01, out: 0.5 }, web: true, webMode: "native", webPrice: 14 },
  { id: "gpt-chat-latest", name: "GPT Chat Latest", wire: "responses", context: 128_000, price: { in: 5, cached: 0.5, out: 30 }, web: true, webMode: "native", webPrice: 14 },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", wire: "chat", context: 128_000, price: { in: 1.74, cached: 0.145, out: 3.48 }, webMode: "tools", webPrice: 1, agent: true },
  { id: "deepseek-v4-flash", name: "DeepSeek V4 Flash", wire: "chat", context: 128_000, price: { in: 0.19, cached: 0.028, out: 0.51 }, webMode: "tools", webPrice: 1, agent: true },
  { id: "kimi-k2.6", name: "Kimi K2.6", wire: "chat", context: 256_000, price: { in: 0.95, cached: 0.16, out: 4 }, webMode: "tools", webPrice: 1 },
  { id: "grok-4.3", name: "Grok 4.3", wire: "chat", context: 1_000_000, price: { in: 1.25, cached: 0.2, out: 2.5 }, webMode: "tools", webPrice: 1 },
];
export const DEFAULT_AGENT_MODEL = "gpt-6.1-sol";
export const DEFAULT_CHAT_MODEL = "gpt-6.1-sol";
/** Cheap model used to summarise old context. */
export const COMPACT_MODEL = "gpt-6-luna";

export function modelInfo(id: string, catalog: ModelInfo[] = BUILTIN_MODELS): ModelInfo {
  const found = catalog.find((m) => m.id === id);
  // An own-provider model ("<id>::<model>", docs/11) that is not in the catalog must never be sent to Tokenly.
  if (!found && id.includes("::")) throw new Error(`「${id.split("::").slice(1).join("::")}」是你自己服务商的模型，这里用不了（服务商已删除，或命令行暂不支持）`);
  return (
    found ?? {
      // Unknown models (newly added on the platform): assume the OpenAI-compatible chat shape.
      id,
      name: id,
      wire: "chat",
      context: 128_000,
      price: { in: 0, cached: 0, out: 0 },
    }
  );
}

/** `cost`: what the provider itself reported for these calls (some, e.g. OpenRouter, send it), in its own unit. */
export type Usage = { input: number; cached: number; output: number; cost?: number };
export const addUsage = (a: Usage, b: Usage): Usage => {
  const u: Usage = { input: a.input + b.input, cached: a.cached + b.cached, output: a.output + b.output };
  if (a.cost !== undefined || b.cost !== undefined) u.cost = (a.cost ?? 0) + (b.cost ?? 0);
  return u;
};
export const ZERO_USAGE: Usage = { input: 0, cached: 0, output: 0 };

/** Tokenly USD for a usage record; `input` includes the cached part, as the API reports it. Own-key models: 0. */
export function costUsd(m: ModelInfo, u: Usage) {
  if (m.provider) return 0;
  return ((u.input - u.cached) * m.price.in + u.cached * m.price.cached + u.output * m.price.out) / 1e6;
}
