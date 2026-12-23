// 「服务商」: the user's own API keys from other platforms (docs/11). Keys go to the OS credential
// store through the main process; this page only ever sees their last 4 characters.
import { useEffect, useState } from "react";
import { call } from "./bridge.ts";
import { SearchSettings } from "./SearchSettings.tsx";

type Wire = "chat" | "responses" | "anthropic";
type Search = "responses" | "chat" | "anthropic" | "none";
type ImageApi = "openai" | "dashscope" | "chat";
type VideoApi = "openai" | "dashscope" | "ark" | "zhipu";
type Kind = "chat" | "image" | "video";
type Slot = [string, string];
/** A ComfyUI workflow as core keeps it (docs/15 §B); the graph is passed through untouched. */
type Workflow = { kind: "image" | "video"; graph: Record<string, unknown>; prompt?: Slot; image?: Slot; seeds?: Slot[]; size?: [string, string, string] };
type Imported = { name: string; workflow: Workflow; notes: string[]; prompts: { slot: Slot; label: string; text: string }[] };
type Provider = { id: string; name: string; baseUrl: string; wire: Wire; search: Search; models: string[]; preset: string; keyHint?: string | null; known?: string[]; newModels?: string[]; imageApi?: ImageApi; videoApi?: VideoApi; kinds?: Record<string, Kind>; workflows?: Record<string, Workflow>; account?: { clientId: string; email?: string } };
type Preset = { id: string; name: string; baseUrl: string; wire: Wire; search: Search; keyHint?: string; note?: string; noKey?: boolean; oauth?: boolean };
export type ProviderState = { providers: Provider[]; presets: Preset[]; tavily: boolean; signedIn: boolean };

/** Not chat models (kept in step with core NON_CHAT): unticked by default. */
const NON_CHAT = /(image|video|wan\d|tts|asr|audio|realtime|speech|whisper|embed|rerank|moderation|dall-?e|sora|happyhorse|happywan|ocr)/i;
// 「创作」(docs/13), kept in step with core media.ts: picture / video models by name, API shapes by address.
const VIDEO_RE = /(video|seedance|kling|happyhorse|happywan|hailuo|cogvideo|vidu|pixverse|runway|\bveo|sora|ltx|[-_.](t2v|i2v|r2v|s2v|kf2v)\b)/i;
const IMAGE_RE = /(image|seedream|flux|dall-?e|imagen|cogview|kolors|stable-diffusion|sdxl|ideogram|recraft|banana|midjourney)/i;
const kindOf = (p: Pick<Provider, "kinds">, m: string): Kind => p.kinds?.[m] ?? (VIDEO_RE.test(m) ? "video" : IMAGE_RE.test(m) ? "image" : "chat");
function defaultApis(baseUrl: string): { image: ImageApi; video: VideoApi } {
  let h = "";
  try {
    h = new URL(baseUrl).host.toLowerCase();
  } catch {}
  if (/dashscope|qianwenai|aliyuncs\.com/.test(h)) return { image: "dashscope", video: "dashscope" };
  if (/volces\.com|bytepluses\.com/.test(h)) return { image: "openai", video: "ark" };
  if (/bigmodel\.cn|(^|\.)z\.ai$/.test(h)) return { image: "openai", video: "zhipu" };
  if (/openrouter\.ai/.test(h)) return { image: "chat", video: "openai" };
  return { image: "openai", video: "openai" };
}
const IMAGE_API_LABEL: Record<ImageApi, string> = { openai: "/images/generations（OpenAI 格式，大多数平台）", dashscope: "千问 / 百炼原生接口", chat: "对话接口出图（OpenRouter 等）" };
const VIDEO_API_LABEL: Record<VideoApi, string> = { openai: "/videos（OpenAI 格式）", dashscope: "千问 / 百炼原生接口", ark: "火山方舟（Seedance）", zhipu: "智谱（CogVideoX）" };

const SEARCH_LABEL: Record<Search, string> = {
  none: "不带搜索（用「联网搜索」里的搜索服务）",
  chat: "enable_search 参数（千问 / 百炼）",
  responses: "/responses 的 web_search 工具（OpenAI、千问）",
  anthropic: "Anthropic 的 web_search 工具",
};

export function Providers({ onClose, onChanged, onTokenly }: { onClose?: () => void; onChanged: (s: ProviderState) => void; onTokenly?: () => void }) {
  const [st, setSt] = useState<ProviderState | null>(null);
  const [edit, setEdit] = useState<(Provider & { key: string }) | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [signing, setSigning] = useState(false);

  const apply = (s: ProviderState) => {
    setSt(s);
    onChanged(s);
  };
  useEffect(() => {
    call<ProviderState>("providers:list").then(setSt, (e) => setError((e as Error).message));
  }, []);
  if (!st) return null;

  // 「ChatGPT 订阅」(docs/24): no form to fill, the browser sign-in makes the provider.
  const chatgptLogin = async (id?: string) => {
    setError("");
    setMsg("");
    setSigning(true);
    try {
      const s = await call<ProviderState & { chatgptId: string }>("providers:chatgpt-login", id);
      apply(s);
      const p = s.providers.find((x) => x.id === s.chatgptId);
      if (p) setEdit({ ...p, key: "" });
      setMsg(`已登录 ChatGPT${p?.account?.email ? `（${p.account.email}）` : ""}，勾选要用的模型后保存`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSigning(false);
    }
  };
  const fromPreset = (id: string) => {
    if (st.presets.find((x) => x.id === id)?.oauth) return void chatgptLogin();
    const p = st.presets.find((x) => x.id === id) ?? st.presets[st.presets.length - 1];
    setEdit({ id: "", name: p.id === "custom" ? "" : p.name, baseUrl: p.baseUrl, wire: p.wire, search: p.search, models: [], preset: p.id, key: "" });
    setError("");
    setMsg("");
  };

  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h2 className="grow">服务商</h2>
          {onClose && (
            <button className="link" onClick={onClose}>
              关闭
            </button>
          )}
        </div>
        <p className="muted small">
          模型从哪里来：Tokenly 账号、ChatGPT 订阅，或其他平台的 API key，可以同时用好几家（编程、办公、对话都能用）。用自己的 key 时费用由那个平台计，Studio
          只显示用了多少 token。key 只加密保存在这台电脑的系统凭据库里，不上传到任何地方。
        </p>

        {!edit && (
          <>
            {/* Tokenly first (docs/26): its login lives apart from the providers file, shown here as one of them. */}
            <div className="prov">
              <div className="grow">
                <b>Tokenly</b> <span className="tag new">推荐</span>
                <div className="muted small">{st.signedIn ? "已登录 · 账号名和余额在左下角" : "未登录 · 一个账号用多家主流模型，自带联网搜索，按用量扣余额"}</div>
              </div>
              {!st.signedIn && onTokenly && (
                <button className="btn ghost sm" onClick={onTokenly}>
                  登录
                </button>
              )}
            </div>
            {st.providers.map((p) => (
              <div key={p.id} className="prov">
                <div className="grow">
                  <b>{p.name}</b>
                  <div className="muted small">
                    {p.account ? `ChatGPT 账号 ${p.keyHint ?? "未登录"}` : `${p.baseUrl}`} · {p.models.length} 个模型{p.account ? "" : ` · key ${p.keyHint ?? "未填"}`} · 联网：{p.search === "none" ? (st.tavily ? "搜索服务" : "无") : "自带"}
                  </div>
                  {!!p.newModels?.length && <div className="small new-models">有 {p.newModels.length} 个新模型：{p.newModels.slice(0, 4).join("、")}{p.newModels.length > 4 ? "…" : ""}（点「编辑」勾选）</div>}
                </div>
                <button className="btn ghost sm" onClick={() => setEdit({ ...p, key: "" })}>
                  编辑
                </button>
              </div>
            ))}
            {signing && (
              <div className="row flash">
                <span className="grow">已在浏览器打开 ChatGPT 登录页，登录并同意后会自动回到这里…</span>
                <button className="link small" onClick={() => call("providers:chatgpt-cancel")}>
                  取消
                </button>
              </div>
            )}
            <div className="row">
              <select value="" disabled={signing} onChange={(e) => e.target.value && fromPreset(e.target.value)}>
                <option value="">＋ 添加服务商…</option>
                {st.presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <SearchSettings onChanged={async () => apply(await call<ProviderState>("providers:list"))} />
          </>
        )}

        {edit && <Editor st={st} edit={edit} setEdit={setEdit} apply={apply} setError={setError} setMsg={setMsg} relogin={() => chatgptLogin(edit.id)} />}
        {msg && <div className="flash">{msg}</div>}
        {error && <div className="error">{error}</div>}
      </div>
    </div>
  );
}

function Editor({
  st,
  edit,
  setEdit,
  apply,
  setError,
  setMsg,
  relogin,
}: {
  st: ProviderState;
  edit: Provider & { key: string };
  setEdit: (p: (Provider & { key: string }) | null) => void;
  apply: (s: ProviderState) => void;
  setError: (s: string) => void;
  setMsg: (s: string) => void;
  relogin: () => void;
}) {
  const preset = st.presets.find((x) => x.id === edit.preset);
  // ChatGPT 订阅 (docs/24): everything the plan listed at sign-in, chat models only.
  const [offered, setOffered] = useState<string[]>([...new Set([...edit.models, ...(edit.newModels ?? []), ...(edit.account ? (edit.known ?? []).filter((m) => !NON_CHAT.test(m)) : [])])].sort());
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [manualKind, setManualKind] = useState<Kind | "">("");
  const [busy, setBusy] = useState("");
  const set = (o: Partial<Provider & { key: string }>) => setEdit({ ...edit, ...o });
  const run = async (what: string, fn: () => Promise<void>) => {
    setError("");
    setMsg("");
    setBusy(what);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  };

  const fetchModels = () =>
    run("models", async () => {
      const ids = await call<string[]>("providers:fetch-models", { baseUrl: edit.baseUrl, key: edit.key, id: edit.id || undefined, wire: edit.wire });
      setOffered([...new Set([...edit.models, ...ids])].sort());
      // First fetch: tick the chat models.
      if (!edit.models.length) set({ models: ids.filter((m) => !NON_CHAT.test(m)) });
      setMsg(`拿到 ${ids.length} 个模型`);
    });
  const probe = () =>
    run("probe", async () => {
      const model = edit.models.find((m) => !NON_CHAT.test(m) && kindOf(edit, m) === "chat") ?? edit.models[0];
      if (!model) throw new Error("先勾选至少一个模型");
      const r = await call<{ ok: boolean; detail: string }>("providers:probe", { provider: edit, model, key: edit.key });
      setMsg(r.ok ? `联网可用（${model}：${r.detail}）` : `联网不可用（${model}：${r.detail}）。可以把「自带搜索」改成「不带搜索」，改用「联网搜索」里的搜索服务。`);
    });
  const save = () =>
    run("save", async () => {
      if (!edit.models.length) throw new Error("至少勾选一个模型");
      if (!edit.id && !edit.key.trim() && !preset?.noKey && !preset?.oauth) throw new Error("请填写 API key");
      const { key, keyHint: _k, newModels: _n, ...p } = edit;
      // Everything offered now is "seen": only models added after this count as new next time.
      apply(await call<ProviderState>("providers:save", { ...p, known: [...new Set([...(p.known ?? []), ...offered])] }, key.trim() ? key : undefined));
      setEdit(null);
    });

  const shown = offered.filter((m) => !filter || m.toLowerCase().includes(filter.toLowerCase()));
  const remove = () => run("delete", async () => (apply(await call<ProviderState>("providers:delete", edit.id)), setEdit(null)));
  if (preset?.oauth || edit.account) return <ChatgptEditor edit={edit} set={set} save={save} busy={busy} offered={offered} fetchModels={fetchModels} relogin={relogin} onCancel={() => setEdit(null)} onDelete={edit.id ? remove : undefined} />;
  if (edit.preset === "comfyui" || edit.workflows) return <ComfyEditor edit={edit} set={set} save={save} busy={busy} run={run} setMsg={setMsg} onCancel={() => setEdit(null)} onDelete={edit.id ? () => run("delete", async () => (apply(await call<ProviderState>("providers:delete", edit.id)), setEdit(null))) : undefined} />;
  return (
    <div className="col">
      <div className="field">
        <label>名称</label>
        <input className="input" value={edit.name} placeholder="例如：我的千问" onChange={(e) => set({ name: e.target.value })} />
      </div>
      <div className="field">
        <label>接口地址（Base URL，{edit.wire === "anthropic" ? "Anthropic" : "OpenAI"} 兼容）</label>
        <input className="input" value={edit.baseUrl} placeholder="https://…/v1" onChange={(e) => set({ baseUrl: e.target.value })} />
      </div>
      <div className="field">
        <label>API key{edit.keyHint ? `（已保存 ${edit.keyHint}，留空不改）` : ""}</label>
        <input className="input" type="password" value={edit.key} placeholder={preset?.noKey ? "本机服务可以不填" : (preset?.keyHint ?? "sk-…")} onChange={(e) => set({ key: e.target.value })} />
        {preset?.note && <div className="muted small">{preset.note}</div>}
      </div>
      <div className="row">
        <div className="field grow">
          <label>接口格式</label>
          <select value={edit.wire} onChange={(e) => set({ wire: e.target.value as Wire })}>
            <option value="chat">/chat/completions（大多数平台）</option>
            <option value="responses">/responses（OpenAI 新接口）</option>
            <option value="anthropic">/messages（Anthropic 格式）</option>
          </select>
        </div>
        <div className="field grow">
          <label>自带联网搜索</label>
          <select value={edit.search} onChange={(e) => set({ search: e.target.value as Search })}>
            {(["none", "chat", "responses", "anthropic"] as Search[]).map((x) => (
              <option key={x} value={x} disabled={x !== "none" && x !== edit.wire}>
                {SEARCH_LABEL[x]}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="field">
        <label>
          模型（已选 {edit.models.length} 个）
          <button className="link small" style={{ marginLeft: 8 }} onClick={fetchModels} disabled={!!busy}>
            {busy === "models" ? "获取中…" : "从服务商获取列表"}
          </button>
        </label>
        {offered.length > 8 && <input className="input" placeholder="筛选" value={filter} onChange={(e) => setFilter(e.target.value)} />}
        <div className="model-pick">
          {shown.map((m) => (
            <label key={m} className="row small">
              <input type="checkbox" checked={edit.models.includes(m)} onChange={(e) => set({ models: e.target.checked ? [...edit.models, m] : edit.models.filter((x) => x !== m) })} />
              {m}
              {kindOf(edit, m) === "image" ? <span className="tag">图片</span> : kindOf(edit, m) === "video" ? <span className="tag">视频</span> : NON_CHAT.test(m) && <span className="tag">非对话模型</span>}
              {edit.newModels?.includes(m) && <span className="tag new">新</span>}
            </label>
          ))}
          {!offered.length && <div className="muted small">点「从服务商获取列表」，或在下面手动添加模型名。</div>}
        </div>
        <div className="row">
          <input className="input grow" placeholder="手动添加模型名" value={manual} onChange={(e) => setManual(e.target.value)} />
          <select value={manualKind} onChange={(e) => setManualKind(e.target.value as Kind | "")} title="模型类型：图片、视频模型用在「创作」里">
            <option value="">按名字判断</option>
            <option value="chat">对话</option>
            <option value="image">图片</option>
            <option value="video">视频</option>
          </select>
          <button
            className="btn ghost sm"
            disabled={!manual.trim()}
            onClick={() => {
              const m = manual.trim();
              setOffered([...new Set([...offered, m])]);
              const kinds = { ...(edit.kinds ?? {}) };
              if (manualKind) kinds[m] = manualKind;
              else delete kinds[m];
              set({ models: [...new Set([...edit.models, m])], kinds });
              setManual("");
            }}
          >
            添加
          </button>
        </div>
      </div>

      {(() => {
        const d = defaultApis(edit.baseUrl);
        const hasImage = edit.models.some((m) => kindOf(edit, m) === "image");
        const hasVideo = edit.models.some((m) => kindOf(edit, m) === "video");
        return (
          <>
            <div className="muted small">勾选的图片、视频模型会出现在「创作」里，编程助手也能用图片模型生图；对话模型列表里不会出现它们。</div>
            {(hasImage || hasVideo) && (
              <div className="row">
                {hasImage && (
                  <div className="field grow">
                    <label>生图接口格式</label>
                    <select value={edit.imageApi ?? d.image} onChange={(e) => set({ imageApi: e.target.value as ImageApi })}>
                      {(Object.keys(IMAGE_API_LABEL) as ImageApi[]).map((x) => (
                        <option key={x} value={x}>
                          {IMAGE_API_LABEL[x]}
                          {x === d.image ? "（推荐）" : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                {hasVideo && (
                  <div className="field grow">
                    <label>视频接口格式</label>
                    <select value={edit.videoApi ?? d.video} onChange={(e) => set({ videoApi: e.target.value as VideoApi })}>
                      {(Object.keys(VIDEO_API_LABEL) as VideoApi[]).map((x) => (
                        <option key={x} value={x}>
                          {VIDEO_API_LABEL[x]}
                          {x === d.video ? "（推荐）" : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>
            )}
          </>
        );
      })()}

      <div className="row">
        <button className="btn" onClick={save} disabled={!!busy}>
          保存
        </button>
        {edit.search !== "none" && (
          <button className="btn ghost" onClick={probe} disabled={!!busy} title="用第一个勾选的模型搜索一次（消耗你在该平台的少量额度）">
            {busy === "probe" ? "测试中…" : "测试联网"}
          </button>
        )}
        <button className="link" onClick={() => setEdit(null)}>
          取消
        </button>
        <div className="grow" />
        {edit.id && (
          <button
            className="link small danger-text"
            onClick={() =>
              run("delete", async () => {
                apply(await call<ProviderState>("providers:delete", edit.id));
                setEdit(null);
              })
            }
          >
            删除这个服务商
          </button>
        )}
      </div>
    </div>
  );
}

/** A ComfyUI 「服务商」: its address, and the workflows imported from it (docs/15 §B). */
function ComfyEditor({
  edit,
  set,
  save,
  busy,
  run,
  setMsg,
  onCancel,
  onDelete,
}: {
  edit: Provider & { key: string };
  set: (o: Partial<Provider & { key: string }>) => void;
  save: () => void;
  busy: string;
  run: (what: string, fn: () => Promise<void>) => Promise<void>;
  setMsg: (s: string) => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const [last, setLast] = useState<Imported | null>(null);
  const wfs = edit.workflows ?? {};
  const put = (name: string, w: Workflow | null, rename?: string) => {
    const next = { ...wfs };
    delete next[name];
    if (w) next[rename ?? name] = w;
    set({ workflows: next, models: Object.keys(next), kinds: Object.fromEntries(Object.entries(next).map(([n, x]) => [n, x.kind])) });
  };
  const importOne = () =>
    run("import", async () => {
      const r = await call<Imported | null>("providers:comfy-import");
      if (!r) return;
      let name = r.name || "工作流";
      for (let k = 2; wfs[name]; k++) name = `${r.name}-${k}`;
      put(name, r.workflow);
      setLast({ ...r, name });
      setMsg(`已导入「${name}」，保存后会出现在「创作」里`);
    });
  const check = () =>
    run("check", async () => {
      const v = await call<string>("providers:comfy-check", { baseUrl: edit.baseUrl, key: edit.key, id: edit.id || undefined });
      setMsg(`连接正常（ComfyUI ${v}）`);
    });
  return (
    <div className="col">
      <div className="field">
        <label>名称</label>
        <input className="input" value={edit.name} placeholder="例如：我的 ComfyUI" onChange={(e) => set({ name: e.target.value })} />
      </div>
      <div className="field">
        <label>ComfyUI 地址</label>
        <input className="input" value={edit.baseUrl} placeholder="http://127.0.0.1:8188" onChange={(e) => set({ baseUrl: e.target.value })} />
        <div className="muted small">本机默认是 http://127.0.0.1:8188。自建在别的电脑上时，填那台电脑的地址（ComfyUI 要用 --listen 启动）。</div>
      </div>
      <div className="field">
        <label>API key{edit.keyHint ? `（已保存 ${edit.keyHint}，留空不改）` : "（本机不用填）"}</label>
        <input className="input" type="password" value={edit.key} placeholder="本机不用填" onChange={(e) => set({ key: e.target.value })} />
      </div>
      <div className="field">
        <label>
          工作流（{Object.keys(wfs).length} 个）
          <button className="link small" style={{ marginLeft: 8 }} onClick={importOne} disabled={!!busy}>
            {busy === "import" ? "导入中…" : "导入工作流…"}
          </button>
          <button className="link small" style={{ marginLeft: 8 }} onClick={check} disabled={!!busy || !edit.baseUrl}>
            {busy === "check" ? "连接中…" : "测试连接"}
          </button>
        </label>
        <div className="muted small">
          在 ComfyUI 里把工作流调通后，用菜单「工作流 → 导出（API）」存成 JSON，再在这里导入。Studio 只填提示词、参考图、随机种子和画幅，其余照工作流原样运行；需要的模型和自定义节点要装在 ComfyUI 那边。
        </div>
        <div className="model-pick">
          {Object.entries(wfs).map(([name, w]) => (
            <div key={name} className="row small wf-row">
              <input className="input grow" defaultValue={name} onBlur={(e) => e.target.value.trim() && e.target.value.trim() !== name && !wfs[e.target.value.trim()] && put(name, w, e.target.value.trim().slice(0, 40))} />
              <select value={w.kind} onChange={(e) => put(name, { ...w, kind: e.target.value as "image" | "video" })} title="出图片还是视频">
                <option value="image">图片</option>
                <option value="video">视频</option>
              </select>
              <span className="muted">{w.prompt ? "提示词 ✓" : "无提示词"} · {w.image ? "参考图 ✓" : "无参考图"}</span>
              <button className="link small danger-text" onClick={() => put(name, null)}>
                移除
              </button>
            </div>
          ))}
          {!Object.keys(wfs).length && <div className="muted small">还没有工作流。</div>}
        </div>
        {last && wfs[last.name] && (
          <div className="wf-notes small">
            <div>「{last.name}」识别结果：</div>
            <ul>
              {last.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
            {last.prompts.length > 1 && (
              <label className="row">
                提示词填到：
                <select
                  value={wfs[last.name].prompt?.join(":") ?? ""}
                  onChange={(e) => {
                    const p = last.prompts.find((x) => x.slot.join(":") === e.target.value);
                    put(last.name, { ...wfs[last.name], ...(p ? { prompt: p.slot } : { prompt: undefined }) });
                  }}
                >
                  <option value="">不填（用工作流里原本的）</option>
                  {last.prompts.map((p) => (
                    <option key={p.slot.join(":")} value={p.slot.join(":")} title={p.text.slice(0, 200)}>
                      {p.label}：{p.text.slice(0, 24)}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
        )}
      </div>
      <div className="row">
        <button className="btn" onClick={save} disabled={!!busy || !Object.keys(wfs).length}>
          保存
        </button>
        <button className="link" onClick={onCancel}>
          取消
        </button>
        <div className="grow" />
        {onDelete && (
          <button className="link small danger-text" onClick={onDelete}>
            删除这个服务商
          </button>
        )}
      </div>
    </div>
  );
}

/** 「ChatGPT 订阅」(docs/24): the account, its models, sign in again or sign out. No address or key. */
function ChatgptEditor({
  edit,
  set,
  save,
  busy,
  offered,
  fetchModels,
  relogin,
  onCancel,
  onDelete,
}: {
  edit: Provider & { key: string };
  set: (o: Partial<Provider & { key: string }>) => void;
  save: () => void;
  busy: string;
  offered: string[];
  fetchModels: () => void;
  relogin: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  return (
    <div className="col">
      <div className="field">
        <label>名称</label>
        <input className="input" value={edit.name} onChange={(e) => set({ name: e.target.value })} />
      </div>
      <div className="field">
        <label>ChatGPT 账号</label>
        <div className="row">
          <span className="grow">{edit.account?.email ?? (edit.account ? "已登录" : "未登录")}</span>
          <button className="link small" onClick={relogin} disabled={!!busy}>
            重新登录
          </button>
        </div>
        <div className="muted small">调用从你的 ChatGPT 订阅额度里扣（Plus 每 5 小时的额度和 Codex 等应用共用），不产生其他费用。联网用 OpenAI 自带的搜索，也算在订阅额度里；不支持生图。</div>
      </div>
      <div className="field">
        <label>
          模型（已选 {edit.models.length} 个）
          <button className="link small" style={{ marginLeft: 8 }} onClick={fetchModels} disabled={!!busy || !edit.id}>
            {busy === "models" ? "获取中…" : "刷新列表"}
          </button>
        </label>
        <div className="model-pick">
          {offered.map((m) => (
            <label key={m} className="row small">
              <input type="checkbox" checked={edit.models.includes(m)} onChange={(e) => set({ models: e.target.checked ? [...edit.models, m] : edit.models.filter((x) => x !== m) })} />
              {m}
              {edit.newModels?.includes(m) && <span className="tag new">新</span>}
            </label>
          ))}
          {!offered.length && <div className="muted small">点「刷新列表」获取这个订阅能用的模型。</div>}
        </div>
      </div>
      <div className="row">
        <button className="btn" onClick={save} disabled={!!busy}>
          保存
        </button>
        <button className="link" onClick={onCancel}>
          取消
        </button>
        <div className="grow" />
        {onDelete && (
          <button className="link small danger-text" onClick={onDelete} title="在 OpenAI 那边注销登录，并删除这个服务商">
            退出登录并删除
          </button>
        )}
      </div>
    </div>
  );
}
