// Model picking shared by the three pages: Tokenly's models and the user's own providers (docs/11).
import { useEffect, useState } from "react";
import { usd, type ModelInfo } from "./bridge.ts";

type Usage = { input: number; cached?: number; output: number; cost?: number };

/** <option>s grouped by who serves (and bills) the model. */
export function ModelOptions({ models, prices }: { models: ModelInfo[]; prices?: boolean }) {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const g = m.provider ? m.provider.name : "Tokenly";
    groups.set(g, [...(groups.get(g) ?? []), m]);
  }
  return (
    <>
      {[...groups].map(([g, list]) => (
        <optgroup key={g} label={g === "Tokenly" ? "Tokenly（按量扣余额）" : `${g}（你自己的 key）`}>
          {list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {prices && !m.provider ? ` · 输入 $${m.price.in} / 输出 $${m.price.out}（每百万 token）` : ""}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}

/**
 * The model to use: the one chosen before (kept in localStorage under `key`) when it still exists,
 * else the preferred ones, else the first. Own-key-only users have no Tokenly models at all.
 */
export function useModel(models: ModelInfo[], key: string, preferred: string[]) {
  const [model, set] = useState(() => localStorage.getItem(key) ?? "");
  useEffect(() => {
    if (!models.length || models.some((m) => m.id === model)) return;
    set(preferred.find((p) => models.some((m) => m.id === p)) ?? models[0].id);
  }, [models, model]); // eslint-disable-line react-hooks/exhaustive-deps
  const choose = (id: string) => {
    set(id);
    localStorage.setItem(key, id);
  };
  return [model, choose] as const;
}

/** Whether a model can search, and the hover text for the web switch. */
export function webInfo(m: ModelInfo | undefined): { can: boolean; title: string; by?: string } {
  const can = m?.webMode === "native" || m?.webMode === "tools" || (m?.webMode === undefined && !!m?.web);
  if (!can) return { can, title: m?.provider ? "这个服务商不带联网搜索；在「服务商 → 联网搜索」里加一个搜索服务后可以联网" : "这个模型不支持联网搜索" };
  if (m?.provider) {
    if (m.webMode === "native") return { can, by: `${m.provider.name} 自带搜索`, title: `用 ${m.provider.name} 自带的联网搜索，用量计入你在 ${m.provider.name} 的额度` };
    if (m.webBy && m.webBy !== "Tokenly") return { can, by: `${m.webBy} 搜索`, title: `搜索用你在「联网搜索」里设置的服务（先用 ${m.webBy}，出错换下一个）` };
    return { can, by: "Tokenly 搜索，扣 Tokenly 余额", title: `${m.provider.name} 不带联网搜索，改用 Tokenly 的搜索：每次 $${((m.webPrice ?? 1) / 1000).toFixed(3)}，从 Tokenly 余额扣` };
  }
  const price = m?.webPrice ?? 14;
  return { can, title: `允许搜索网页、读取网页。${price > 0 ? `每次 $${(price / 1000).toFixed(3)}` : "搜索暂不收费"}，网页内容按输入 token 计费` };
}

export const isOwn = (id: string) => id.includes("::");

/** 12.3K style. */
export const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));

/**
 * What a session or reply used. Own-key models: tokens (never a Tokenly price, docs/11), plus the
 * provider's own cost when it reported one; any Tokenly money (searches, Tokenly models) in dollars.
 */
export function spend(cost: number, usage: Usage | undefined, own: boolean) {
  // Share of the input served from the provider's cache, which costs a fraction of the rest (docs/16 §6).
  const hit = usage && usage.input > 0 ? Math.round((100 * (usage.cached ?? 0)) / usage.input) : null;
  if (!own) return usd(cost) + (hit !== null ? ` · 缓存命中 ${hit}%` : "");
  const parts = [`输入 ${tokens(usage?.input ?? 0)}${hit !== null ? `（缓存命中 ${hit}%）` : ""} · 输出 ${tokens(usage?.output ?? 0)} tokens`];
  if (usage?.cost) parts.push(`服务商计费 ${usage.cost.toFixed(4)}`);
  if (cost > 0) parts.push(`Tokenly ${usd(cost)}`);
  return parts.join(" · ");
}
