/**
 * Where a model's requests and searches go, for the desktop app and the CLI alike (docs/26 step 1):
 * Tokenly's models to Tokenly (when signed in), the user's own providers' models to that provider,
 * searches of models without their own to the user's search services (docs/27).
 */
import type { Client } from "./api.ts";
import type { ModelInfo } from "./models.ts";
import { loadProviders, providerClient, providerModels } from "./providers.ts";
import { pageReader, readsPages } from "./reader.ts";
import { searchChain, searchFallbackOf, usableSearch } from "./search.ts";
import { webService, type WebService } from "./web.ts";

/** The chat models of every saved provider, with the search they would use. */
export function ownModels(signedIn: boolean, tokenlyWebPricePer1k = 1): ModelInfo[] {
  const fb = searchFallbackOf(usableSearch(signedIn), tokenlyWebPricePer1k);
  return loadProviders().flatMap((p) => providerModels(p, fb));
}

/** `tokenly`: Tokenly's client when signed in, else null. */
export function modelRoutes(tokenly: () => Client | null) {
  const clientFor = (m: ModelInfo): Client => {
    if (!m.provider) {
      const t = tokenly();
      if (!t) throw new Error("这是 Tokenly 的模型，请先登录 Tokenly，或换一个你自己服务商的模型");
      return t;
    }
    const p = loadProviders().find((x) => x.id === m.provider!.id);
    if (!p) throw new Error(`服务商「${m.provider.name}」已删除`);
    return providerClient(p);
  };
  /** undefined: the default (Tokenly's own search for Tokenly models, none otherwise). */
  const webFor = (m: ModelInfo): WebService | undefined => {
    // A built-in search cannot open a given URL: read_page by the provider's extractor or on this computer (reader.ts).
    if (m.provider && readsPages(m)) return pageReader(clientFor(m), m);
    if (!m.provider || m.webMode !== "tools") return undefined;
    const t = tokenly();
    return searchChain(usableSearch(!!t), t ? webService(t) : null) ?? undefined;
  };
  return { clientFor, webFor };
}
