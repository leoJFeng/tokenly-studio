// 「创作」(docs/13): pictures and videos with Tokenly's models or the user's own providers'. Basic
// calls only: prompt, shape, the options the model takes, references / first frame. History stays here.
import { useEffect, useMemo, useState } from "react";
import { call, usd, type ModelInfo } from "./bridge.ts";
import { MediaOptions, onCreation, PREFERRED_IMAGE, useMediaChoice, useMediaModels, type Creation, type MediaModel, type TokenlyImage, type TokenlyVideo } from "./Media.tsx";

type Kind = "image" | "video";
type Input = { path: string; url: string; name?: string };
const ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4"];
/** The listed shape closest to a picture's (「P图」 keeps the original's shape). */
function nearestAspect(url: string): Promise<string> {
  return new Promise((ok) => {
    const img = new Image();
    img.onload = () => {
      const r = img.naturalWidth / Math.max(1, img.naturalHeight);
      const off = (a: string) => {
        const [w, h] = a.split(":").map(Number);
        return Math.abs(Math.log(r / (w / h)));
      };
      ok(ASPECTS.reduce((best, a) => (off(a) < off(best) ? a : best)));
    };
    img.onerror = () => ok("1:1");
    img.src = url;
  });
}
const OTHER_RESOLUTIONS = ["480P", "720P", "1080P"];
const PREFERRED_VIDEO = ["minimax-h3-max-turbo", "kling-v3-pro"];

export function CreateView({ models, onSpent, onProviders }: { models: ModelInfo[]; onSpent: () => void; onProviders: () => void }) {
  const [kind, setKind] = useState<Kind>(() => (localStorage.getItem("create.kind") === "video" ? "video" : "image"));
  const media = useMediaModels(models);
  const [history, setHistory] = useState<Creation[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Picked in the form; shared so 「做成视频」 / 「作为参考」 can hand pictures over.
  const [refs, setRefs] = useState<Input[]>([]);
  const [frame, setFrame] = useState<Input | null>(null);
  // 「P图」 (docs/29): change one picture as described; the result can be changed again.
  const [editing, setEditing] = useState<Input | null>(null);
  const [imgMode, setImgMode] = useState<"new" | "edit">("new");

  useEffect(() => {
    call<Creation[]>("create:list").then(setHistory, () => {});
    return onCreation((c) => {
      setHistory((h) => h.map((x) => (x.id === c.id ? c : x)));
      if (c.costUsd) onSpent();
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const switchKind = (k: Kind) => {
    setKind(k);
    localStorage.setItem("create.kind", k);
    setError("");
  };
  const list = media.list.filter((m) => m.kind === kind);
  const shown = history.filter((c) => c.kind === kind);

  const add = (c: Creation) => setHistory((h) => [c, ...h.filter((x) => x.id !== c.id)]);
  const remove = async (id: string) => setHistory(await call<Creation[]>("create:delete", id));

  return (
    <section className="pane create">
      <header className="bar">
        <b>创作</b>
        <div className="seg sm">
          <button className={kind === "image" ? "on" : ""} onClick={() => switchKind("image")}>
            🖼 图片
          </button>
          <button className={kind === "video" ? "on" : ""} onClick={() => switchKind("video")}>
            🎬 视频
          </button>
        </div>
        <div className="grow" />
        <span className="muted small">作品只保存在这台电脑上</span>
        <button
          className="btn sm ghost"
          disabled={!shown.some((c) => c.status === "done")}
          title="把这一栏已完成的作品复制到一个新文件夹，附带 manifest.json；PNG 里写入提示词和模型，可在别的软件里查看"
          onClick={() =>
            call<{ folder: string; files: number } | null>("create:export", { kind }).then(
              (r) => r && setError(""),
              (e) => setError((e as Error).message),
            )
          }
        >
          导出{kind === "image" ? "全部图片" : "全部视频"}
        </button>
      </header>
      <div className="create-body">
        <aside className="create-form">
          {!list.length ? (
            <div className="create-empty">
              <p>还没有可用的{kind === "image" ? "生图" : "视频"}模型。</p>
              <p className="muted small">
                {media.signedIn ? "" : "登录 Tokenly 即可使用 Tokenly 的模型（按量扣余额）；"}也可以在「服务商」里添加自己的 key，勾选其中的{kind === "image" ? "图片" : "视频"}模型（如 qwen-image、wan、Seedream、Seedance、CogVideoX）。
              </p>
              <button className="btn ghost sm" onClick={onProviders}>
                打开服务商
              </button>
            </div>
          ) : kind === "image" ? (
            <ImageForm list={list} refs={refs} setRefs={setRefs} mode={imgMode} setMode={setImgMode} editing={editing} setEditing={setEditing} busy={busy} setBusy={setBusy} setError={setError} onDone={(c) => (add(c), c.costUsd && onSpent())} />
          ) : (
            <VideoForm list={list} frame={frame} setFrame={setFrame} busy={busy} setBusy={setBusy} setError={setError} onDone={(c) => (add(c), c.costUsd && onSpent())} />
          )}
          {error && <div className="error">{error}</div>}
        </aside>
        <div className="create-gallery scroll">
          {busy && kind === "image" && (
            <div className="card running">
              <span className="spinner" /> 生成中…（通常 10–60 秒）
            </div>
          )}
          {!shown.length && !busy && <div className="empty">生成的{kind === "image" ? "图片" : "视频"}会出现在这里。</div>}
          {shown.map((c) => (
            <Card
              key={c.id}
              c={c}
              onRemove={() => remove(c.id)}
              onRef={(i) => {
                switchKind("image");
                setRefs((r) => [...r.filter((x) => x.path !== c.files[i]), { path: c.files[i], url: c.urls[i] }].slice(-4));
              }}
              onVideo={(i) => {
                switchKind("video");
                setFrame({ path: c.files[i], url: c.urls[i] });
              }}
              onEdit={(i) => {
                switchKind("image");
                setImgMode("edit");
                setEditing({ path: c.files[i], url: c.urls[i] });
              }}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

function ImageForm({ list, refs, setRefs, mode, setMode, editing, setEditing, busy, setBusy, setError, onDone }: { list: MediaModel[]; refs: Input[]; setRefs: (f: (r: Input[]) => Input[]) => void; mode: "new" | "edit"; setMode: (m: "new" | "edit") => void; editing: Input | null; setEditing: (i: Input | null) => void; busy: boolean; setBusy: (b: boolean) => void; setError: (s: string) => void; onDone: (c: Creation) => void }) {
  const [model, setModel] = useMediaChoice(list, "create.image.model", PREFERRED_IMAGE);
  const [prompt, setPrompt] = useState("");
  const [aspect, setAspect] = useState("1:1");
  const [n, setN] = useState(1);
  const [quality, setQuality] = useState<"low" | "medium" | "high">("medium");
  const m = list.find((x) => x.id === model);
  const tokenly = m?.source === "tokenly";
  const comfy = m?.comfy;
  const price = (m?.tokenly as TokenlyImage | undefined)?.typical_usd ?? 0.05;
  const edit = mode === "edit";
  // A workflow without a picture input cannot change one.
  const canEdit = !comfy || comfy.image;
  const [change, setChange] = useState("");
  useEffect(() => {
    if (edit && editing) nearestAspect(editing.url).then(setAspect);
  }, [edit, editing]);

  async function go() {
    setError("");
    setBusy(true);
    try {
      const c = await call<Creation>(
        "create:image",
        edit
          ? { model, prompt: change, aspect, n, ...(tokenly ? { quality } : {}), refs: editing ? [editing.path] : [], edit: true }
          : { model, prompt, aspect, n, ...(tokenly ? { quality } : {}), refs: refs.map((r) => r.path) },
      );
      // Done: the new picture is the one to keep changing (「接着改」).
      if (edit && c.status === "done" && c.files?.[0]) {
        setEditing({ path: c.files[0], url: c.urls[0] });
        setChange("");
      }
      onDone(c);
      if (c.status === "failed") setError(c.error ?? "生成失败");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="col">
      <div className="seg sm">
        <button className={!edit ? "on" : ""} onClick={() => setMode("new")}>
          生成图片
        </button>
        <button className={edit ? "on" : ""} onClick={() => setMode("edit")} title="上传一张图片，用文字描述要怎么改">
          P图
        </button>
      </div>
      <div className="field">
        <label>模型</label>
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <MediaOptions models={list} />
        </select>
      </div>
      {edit && (
        <>
          <Inputs label="要修改的图片" items={editing ? [editing] : []} max={1} onAdd={(f) => f[0] && setEditing(f[0])} onRemove={() => setEditing(null)} />
          <div className="field">
            <label>描述要怎么改</label>
            <textarea className="input" rows={5} value={change} placeholder="例如：把背景换成海边日落；去掉右边的路人；衣服换成红色；加一行字「新品上市」" onChange={(e) => setChange(e.target.value)} />
          </div>
          {!canEdit && <div className="error">这个工作流没有图片输入，不能用来 P图，请换一个模型。</div>}
          <div className="muted small">
            改完的图出现在右边，并自动成为下一次要改的图，可以一步一步接着改。画幅默认跟原图一样。
            {tokenly ? `按实际用量从 Tokenly 余额扣费，中等画质约 $${price.toFixed(2)} / 张。` : comfy ? "" : `费用计入你在「${m?.sourceName}」的账户。`}
            效果因模型而异，支持改图的模型（GPT Image、Seedream、千问图像编辑、Gemini 等）效果最好。
          </div>
        </>
      )}
      <div className="field" hidden={edit}>
        <label>描述你想要的画面</label>
        <textarea className="input" rows={6} value={prompt} placeholder="例如：一只戴宇航员头盔的橘猫，站在月球表面，远处是地球，写实摄影风格" onChange={(e) => setPrompt(e.target.value)} />
      </div>
      <div className="field" hidden={!!comfy && !comfy.size}>
        <label>画幅</label>
        <div className="seg sm">
          {ASPECTS.map((a) => (
            <button key={a} className={aspect === a ? "on" : ""} onClick={() => setAspect(a)}>
              {a}
            </button>
          ))}
        </div>
      </div>
      <div className="row">
        <div className="field grow">
          <label>张数</label>
          <select value={n} onChange={(e) => setN(Number(e.target.value))}>
            {[1, 2, 3, 4].map((x) => (
              <option key={x} value={x}>
                {x} 张
              </option>
            ))}
          </select>
        </div>
        {tokenly && (
          <div className="field grow">
            <label>画质</label>
            <select value={quality} onChange={(e) => setQuality(e.target.value as typeof quality)}>
              <option value="low">低（最便宜）</option>
              <option value="medium">中</option>
              <option value="high">高（约贵 3 倍）</option>
            </select>
          </div>
        )}
      </div>
      {!edit && (!comfy || comfy.image) && (
        <Inputs label={comfy ? "参考图（放进工作流的 LoadImage，只用第一张）" : "参考图（可选，最多 4 张）"} items={refs} max={comfy ? 1 : 4} onAdd={(f) => setRefs((r) => [...r, ...f].slice(0, comfy ? 1 : 4))} onRemove={(p) => setRefs((r) => r.filter((x) => x.path !== p))} />
      )}
      <div className="muted small" hidden={edit}>
        {comfy
          ? `在「${m?.sourceName}」上运行这个工作流，不经过 Tokenly、不产生 Tokenly 费用。要几张就按顺序跑几次，每次换随机种子。${comfy.prompt ? "" : "这个工作流没有提示词输入，提示词只作为记录。"}`
          : tokenly
            ? `按实际用量从 Tokenly 余额扣费，中等画质约 $${price.toFixed(2)} / 张。`
            : `费用计入你在「${m?.sourceName}」的账户。`}
      </div>
      <button className="btn wide" disabled={busy || !model || (edit ? !change.trim() || !editing || !canEdit : !prompt.trim())} onClick={go}>
        {busy ? (edit ? "修改中…" : "生成中…") : edit ? `开始修改${n > 1 ? `（出 ${n} 张）` : ""}` : `生成${n > 1 ? ` ${n} 张` : ""}`}
      </button>
    </div>
  );
}

function VideoForm({ list, frame, setFrame, busy, setBusy, setError, onDone }: { list: MediaModel[]; frame: Input | null; setFrame: (f: Input | null) => void; busy: boolean; setBusy: (b: boolean) => void; setError: (s: string) => void; onDone: (c: Creation) => void }) {
  const [model, setModel] = useMediaChoice(list, "create.video.model", PREFERRED_VIDEO);
  const m = list.find((x) => x.id === model);
  const tv = m?.source === "tokenly" ? (m.tokenly as TokenlyVideo) : undefined;
  const comfy = m?.comfy;
  const [prompt, setPrompt] = useState("");
  const [aspect, setAspect] = useState("16:9");
  const [resolution, setResolution] = useState("");
  const [seconds, setSeconds] = useState("");
  const [audio, setAudio] = useState<"" | "on" | "off">("");
  // Tokenly's models say what they take; others get the common choices and "默认".
  useEffect(() => {
    setResolution(tv?.default_resolution ?? "");
    setSeconds(tv ? String(tv.default_duration) : "");
    if (tv && !tv.aspects.includes(aspect)) setAspect(tv.aspects[0]);
    setAudio(tv?.audio ? "on" : "");
  }, [model]); // eslint-disable-line react-hooks/exhaustive-deps
  const aspects = tv?.aspects.filter((a) => ASPECTS.includes(a)) ?? ASPECTS;
  const maxSec = tv && resolution ? (tv.max_seconds?.[resolution] ?? null) : null;
  const durations = tv ? tv.durations.filter((d) => maxSec === null || d <= maxSec) : [];
  const estimate = useMemo(() => {
    if (!tv || !resolution || !seconds) return null;
    const rate = (audio === "on" && tv.audio_prices?.[resolution]) || tv.prices[resolution];
    return rate ? rate * Number(seconds) : null;
  }, [tv, resolution, seconds, audio]);

  async function go() {
    setError("");
    setBusy(true);
    try {
      const c = await call<Creation>("create:video", {
        model,
        prompt,
        aspect,
        ...(resolution ? { resolution } : {}),
        ...(Number(seconds) > 0 ? { seconds: Number(seconds) } : {}),
        ...(audio ? { audio: audio === "on" } : {}),
        ...(frame ? { image: frame.path } : {}),
      });
      onDone(c);
      if (c.status === "failed") setError(c.error ?? "提交失败");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="col">
      <div className="field">
        <label>模型</label>
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <MediaOptions models={list} />
        </select>
        {tv?.desc && <div className="muted small">{tv.desc}</div>}
      </div>
      <div className="field">
        <label>描述视频内容</label>
        <textarea className="input" rows={5} value={prompt} placeholder="例如：清晨的海边，海浪缓缓拍打礁石，镜头慢慢推近，阳光从云层中洒下" onChange={(e) => setPrompt(e.target.value)} />
      </div>
      {(!comfy || comfy.image) && (
        <Inputs label={comfy ? "输入图（放进工作流的 LoadImage）" : "首帧图（可选：让视频从这张图开始）"} items={frame ? [frame] : []} max={1} onAdd={(f) => setFrame(f[0] ?? null)} onRemove={() => setFrame(null)} />
      )}
      {!frame && (!comfy || comfy.size) && (
        <div className="field">
          <label>画幅</label>
          <div className="seg sm">
            {aspects.map((a) => (
              <button key={a} className={aspect === a ? "on" : ""} onClick={() => setAspect(a)}>
                {a}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="row" hidden={!!comfy}>
        <div className="field grow">
          <label>分辨率</label>
          <select value={resolution} onChange={(e) => setResolution(e.target.value)}>
            {!tv && <option value="">默认</option>}
            {(tv?.resolutions ?? OTHER_RESOLUTIONS).map((r) => (
              <option key={r} value={r}>
                {r}
                {tv ? ` · $${tv.prices[r]}/秒` : ""}
              </option>
            ))}
          </select>
        </div>
        <div className="field grow">
          <label>时长（秒）</label>
          {tv ? (
            <select value={seconds} onChange={(e) => setSeconds(e.target.value)}>
              {durations.map((d) => (
                <option key={d} value={d}>
                  {d} 秒
                </option>
              ))}
            </select>
          ) : (
            <input className="input" type="number" min={1} max={60} placeholder="默认" value={seconds} onChange={(e) => setSeconds(e.target.value)} />
          )}
        </div>
        {(!tv || tv.audio) && (
          <div className="field grow">
            <label>声音</label>
            <select value={audio} onChange={(e) => setAudio(e.target.value as typeof audio)}>
              {!tv && <option value="">默认</option>}
              <option value="on">生成声音</option>
              <option value="off">无声</option>
            </select>
          </div>
        )}
      </div>
      <div className="muted small">
        {comfy
          ? `在「${m?.sourceName}」上运行这个工作流，分辨率、时长等由工作流自己决定，不产生 Tokenly 费用。跑完后会自动取回视频，可以关掉 Studio，下次打开继续查。`
          : tv
          ? `提交时从 Tokenly 余额扣${estimate !== null ? ` ${usd(estimate)}` : "费"}，生成失败自动退款。${tv.typical_seconds ? `通常要 ${Math.ceil(tv.typical_seconds / 60)} 分钟左右。` : ""}`
          : `费用计入你在「${m?.sourceName}」的账户。参数按模型支持的填，不支持的会由服务商报错。视频通常要几分钟，可以关掉 Studio，下次打开会继续查。`}
      </div>
      <button className="btn wide" disabled={busy || !prompt.trim() || !model} onClick={go}>
        {busy ? "提交中…" : "生成视频"}
      </button>
    </div>
  );
}

/** Pictures given to the model: picked from disk, or handed over from the history. */
function Inputs({ label, items, max, onAdd, onRemove }: { label: string; items: Input[]; max: number; onAdd: (f: Input[]) => void; onRemove: (path: string) => void }) {
  return (
    <div className="field">
      <label>{label}</label>
      <div className="inputs">
        {items.map((r) => (
          <div key={r.path} className="thumb" title={r.name ?? r.path}>
            <img src={r.url} alt="" />
            <button className="x" onClick={() => onRemove(r.path)} title="移除">
              ×
            </button>
          </div>
        ))}
        {items.length < max && (
          <button
            className="thumb add"
            onClick={async () => {
              const picked = await call<{ path: string; name: string; dataUrl: string }[]>("create:pick-images");
              onAdd(picked.slice(0, max - items.length).map((p) => ({ path: p.path, url: p.dataUrl, name: p.name })));
            }}
          >
            ＋
          </button>
        )}
      </div>
    </div>
  );
}

function Card({ c, onRemove, onRef, onVideo, onEdit }: { c: Creation; onRemove: () => void; onRef: (i: number) => void; onVideo: (i: number) => void; onEdit: (i: number) => void }) {
  const [big, setBig] = useState<string | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (c.status !== "running") return;
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [c.status]);
  const waited = Math.floor((Date.now() - c.createdAt) / 1000);
  const bill = c.costUsd !== undefined ? usd(c.costUsd) : c.source !== "Tokenly" ? `计入 ${c.source}${c.providerCost !== undefined ? `（${c.providerCost.toFixed(4)}）` : ""}` : "";
  return (
    <div className={`card ${c.status}`}>
      {c.status === "running" ? (
        <div className="card-wait">
          <span className="spinner" /> 生成中，已等待 {waited >= 60 ? `${Math.floor(waited / 60)} 分 ${waited % 60} 秒` : `${waited} 秒`}
        </div>
      ) : c.status === "failed" ? (
        <div className="error">{c.error ?? "生成失败"}</div>
      ) : c.kind === "image" ? (
        <div className={`card-images n${c.urls.length}`}>
          {c.urls.map((u, i) => (
            <div key={u} className="card-img">
              <img src={u} alt="" onClick={() => setBig(u)} />
              <div className="card-img-acts">
                <button className="link small" onClick={() => call("create:save-as", c.id, i)}>
                  另存为
                </button>
                <button className="link small" onClick={() => onEdit(i)} title="用文字描述要怎么改这张图">
                  P图
                </button>
                <button className="link small" onClick={() => onRef(i)}>
                  作为参考
                </button>
                <button className="link small" onClick={() => onVideo(i)}>
                  做成视频
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <video src={c.urls[0]} controls className="card-video" />
      )}
      {c.status === "done" && c.error && <div className="muted small">{c.error}</div>}
      <div className="card-meta">
        <div className="card-prompt" title={c.prompt}>
          {c.edit && <span className="tag new">P图</span>}
          {c.prompt}
        </div>
        <div className="muted small">
          {c.modelName} · {c.source} · {c.aspect}
          {c.resolution ? ` · ${c.resolution}` : ""}
          {c.seconds ? ` · ${c.seconds} 秒` : ""} · {new Date(c.createdAt).toLocaleString("zh-CN")}
          {bill ? ` · ${bill}` : ""}
        </div>
        <div className="row">
          {c.status === "done" && c.kind === "video" && (
            <button className="link small" onClick={() => call("create:save-as", c.id, 0)}>
              另存为
            </button>
          )}
          {c.status === "done" && (
            <button className="link small" onClick={() => call("create:show", c.id, 0)}>
              在文件夹中显示
            </button>
          )}
          <div className="grow" />
          <button className="link small danger-text" onClick={onRemove} title={c.status === "running" ? "删除记录（服务商那边的任务不会取消）" : "删除"}>
            删除
          </button>
        </div>
      </div>
      {big && (
        <div className="modal-back" onClick={() => setBig(null)}>
          <img className="big-img" src={big} alt="" />
        </div>
      )}
    </div>
  );
}
