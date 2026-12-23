// 「联网搜索」: the search services models without their own search use, in order (docs/27).
// Keys go to the OS credential store through the main process; this page never reads them back.
import { useEffect, useState } from "react";
import { call } from "./bridge.ts";

type Def = { id: string; name: string; key: "required" | "optional" | "none"; keyHint?: string; url?: string; urlEditable?: boolean; needsCx?: boolean; reads: boolean; site: string; note?: string };
type Entry = { id: string; url?: string; cx?: string };
type State = { services: Def[]; order: Entry[]; keys: Record<string, boolean>; usable: string[]; signedIn: boolean };

export function SearchSettings({ onChanged }: { onChanged?: () => void }) {
  const [st, setSt] = useState<State | null>(null);
  const [order, setOrder] = useState<Entry[]>([]);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [tests, setTests] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);

  const load = (s: State) => {
    setSt(s);
    setOrder(s.order);
    setKeys({});
    setDirty(false);
  };
  useEffect(() => {
    call<State>("search:get").then(load, (e) => setError((e as Error).message));
  }, []);
  if (!st) return error ? <div className="error">{error}</div> : null;

  const def = (id: string) => st.services.find((s) => s.id === id)!;
  const change = (next: Entry[]) => {
    setOrder(next);
    setDirty(true);
  };
  const move = (i: number, d: -1 | 1) => {
    const n = [...order];
    [n[i], n[i + d]] = [n[i + d], n[i]];
    change(n);
  };
  const set = (i: number, patch: Partial<Entry>) => change(order.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  const save = async () => {
    try {
      load(await call<State>("search:save", order, keys));
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const test = async (e: Entry) => {
    setTests((t) => ({ ...t, [e.id]: "测试中…" }));
    const r = await call<{ ok: boolean; detail: string }>("search:test", e, keys[e.id] ?? "").catch((x) => ({ ok: false, detail: (x as Error).message }));
    setTests((t) => ({ ...t, [e.id]: (r.ok ? "✓ " : "✗ ") + r.detail }));
  };
  const status = (e: Entry) => {
    const d = def(e.id);
    if (d.id === "tokenly") return st.signedIn ? "可用（已登录 Tokenly）" : "未登录 Tokenly，跳过";
    if (st.usable.includes(d.id)) return "可用";
    if (d.key === "required" && !st.keys[d.id]) return "未填 key，跳过";
    if (d.needsCx && !e.cx) return "未填 cx，跳过";
    return "未保存";
  };

  return (
    <div className="field">
      <label>联网搜索</label>
      <div className="muted small">
        模型自带搜索的（OpenAI、ChatGPT 订阅、Anthropic、千问等）用它自己的。不带的，按下面的顺序用搜索服务：第一个出错就换下一个。都没有就不能联网。
      </div>
      {order.map((e, i) => {
        const d = def(e.id);
        return (
          <div key={e.id} className="card" style={{ padding: 8, margin: "6px 0" }}>
            <div className="row">
              <b className="grow">
                {i + 1}. {d.name}
              </b>
              <span className="muted small">{status(e)}</span>
              <button className="link small" disabled={i === 0} onClick={() => move(i, -1)}>
                ↑
              </button>
              <button className="link small" disabled={i === order.length - 1} onClick={() => move(i, 1)}>
                ↓
              </button>
              <button className="link small" onClick={() => change(order.filter((_, j) => j !== i))}>
                移除
              </button>
            </div>
            <div className="muted small">
              {d.note ? d.note + "。" : ""}
              {d.id !== "tokenly" && (d.reads ? "能读网页。" : "读网页在本机进行。")}
              {d.id !== "tokenly" && (
                <button className="link small" onClick={() => call("open:external", d.site)}>
                  官网
                </button>
              )}
            </div>
            {d.key !== "none" && (
              <div className="row">
                <input
                  className="input grow"
                  type="password"
                  placeholder={st.keys[d.id] ? "key 已保存，输入新的可替换" : (d.keyHint ?? "API key") + (d.key === "optional" ? "（可不填）" : "")}
                  value={keys[d.id] ?? ""}
                  onChange={(ev) => {
                    setKeys({ ...keys, [d.id]: ev.target.value });
                    setDirty(true);
                  }}
                />
                {st.keys[d.id] && (
                  <button className="link small" onClick={() => (setKeys({ ...keys, [d.id]: "" }), change(order))}>
                    删除 key
                  </button>
                )}
              </div>
            )}
            {d.urlEditable && (
              <div className="row">
                <input className="input grow" placeholder={d.url} value={e.url ?? ""} onChange={(ev) => set(i, { url: ev.target.value })} />
              </div>
            )}
            {d.needsCx && (
              <div className="row">
                <input className="input grow" placeholder="搜索引擎 ID（cx）" value={e.cx ?? ""} onChange={(ev) => set(i, { cx: ev.target.value })} />
              </div>
            )}
            <div className="row">
              <button className="btn sm" onClick={() => test(e)}>
                测试
              </button>
              {tests[e.id] && <span className="small">{tests[e.id]}</span>}
            </div>
          </div>
        );
      })}
      <div className="row">
        <select
          value=""
          onChange={(ev) => {
            const id = ev.target.value;
            if (id) change([...order, { id }]);
          }}>
          <option value="">＋ 添加搜索服务…</option>
          {st.services
            .filter((s) => !order.some((e) => e.id === s.id))
            .map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
        </select>
        <button className="btn sm" disabled={!dirty} onClick={save}>
          保存
        </button>
      </div>
      {error && <div className="error">{error}</div>}
    </div>
  );
}
