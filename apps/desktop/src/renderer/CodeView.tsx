import { useEffect, useRef, useState } from "react";
import { ToLatest, useFollow } from "./follow.tsx";
import { call, on, usd, type ApprovalAsk, type BudgetAsk, type CodeEvent, type CodeStart, type ExternalOp, type Item, type Mode, type ModelInfo, type SessionSummary } from "./bridge.ts";
import { Markdown } from "./Markdown.tsx";
import { MediaOptions, PREFERRED_IMAGE, useMediaChoice, useMediaModels } from "./Media.tsx";
import { isOwn, ModelOptions, spend, useModel, webInfo } from "./Models.tsx";

type Entry =
  | { kind: "user"; text: string; queued?: boolean }
  | { kind: "assistant"; text: string; open?: boolean }
  | { kind: "tool"; id: string; tool: string; description: string; status: "running" | "done" | "denied" | "error"; output?: string; diff?: string; live?: string }
  | { kind: "note"; text: string; tone?: "warn" | "error" };
type Plan = { step: string; status: "pending" | "in_progress" | "completed" }[];
type Usage = { input: number; cached: number; output: number; cost?: number };
type Session = { id: string; root: string; title: string; model: string; mode: Mode; web: boolean; image: string | null; cost: number; usage?: Usage };

// docs/20: four levels. 全权 has no line under it: choosing it opens a confirmation instead.
const MODES: { v: Mode; label: string; hint: string }[] = [
  { v: "read-only", label: "只读", hint: "只看不改，不执行命令；读项目文件夹以外的文件夹先问一次" },
  { v: "ask", label: "询问", hint: "改文件、普通命令不问；删除、全局安装、推送部署会问，项目文件夹以外的文件夹每个先问一次" },
  { v: "auto", label: "自动", hint: "改文件、运行命令、删除都不问（可撤销）；推送部署要你在消息里提过，改系统设置、写项目文件夹以外的文件夹仍会问" },
  { v: "full", label: "全权", hint: "" },
];
const isMode = (v: string | null): v is Mode => v === "auto" || v === "ask" || v === "read-only" || v === "full";

/** Shown when 全权 is chosen (docs/20): what it does, the two things it still stops at. */
function FullConfirm({ onYes, onNo }: { onYes: () => void; onNo: () => void }) {
  return (
    <div className="modal-back" onClick={onNo}>
      <div className="modal" style={{ width: 480 }} onClick={(e) => e.stopPropagation()}>
        <h2>切换到全权？</h2>
        <p>助手做任何操作都不再问你：删除、改 git 历史、全局安装、改系统设置、推送和部署，也可以读写项目文件夹以外的文件。</p>
        <ul className="small">
          <li>项目里的改动都能撤销，命令删掉的文件进回收站。</li>
          <li>推送、部署、发布出去的东西撤不回；git 推送可以在「对外操作」里推回去。</li>
          <li>仍会拦下：删除整个磁盘、用户目录或系统文件夹；读过网页后要往外推送、上传、部署时先问你一次。</li>
        </ul>
        <div className="row">
          <div className="grow" />
          <button className="btn ghost" onClick={onNo}>
            取消
          </button>
          <button className="btn danger" onClick={onYes}>
            切换到全权
          </button>
        </div>
      </div>
    </div>
  );
}

/** 对外操作 (docs/20): what reached beyond this computer this session; a git push can be pushed back. */
function ExternalList({ ops, onRevert, onClose }: { ops: ExternalOp[]; onRevert: (at: number) => void; onClose: () => void }) {
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row">
          <h2 className="grow">对外操作</h2>
          <button className="link" onClick={onClose}>
            关闭
          </button>
        </div>
        <p className="muted small">推送、部署、发布、上传这类操作发到了这台电脑以外，不能像文件改动那样撤销。git 推送可以推回去（如果之后没有人再推送过）。</p>
        {!ops.length && <p className="muted">本次会话还没有对外操作。</p>}
        {[...ops].reverse().map((o) => (
          <div key={o.at} className="prov">
            <div className="grow">
              <div className="small muted">
                {new Date(o.at).toLocaleString()} · {o.reason}
              </div>
              <code>{o.command}</code>
              {o.pushed?.map((p) => (
                <div key={p.remote + p.branch} className="small muted">
                  {p.remote}/{p.branch}：{p.before ? p.before.slice(0, 7) : "（新分支）"} → {p.after ? p.after.slice(0, 7) : "（已删除）"}
                </div>
              ))}
            </div>
            {o.pushed?.length ? (
              o.reverted ? (
                <span className="tag">已推回</span>
              ) : (
                <button className="btn ghost sm" onClick={() => onRevert(o.at)}>
                  推回去
                </button>
              )
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
const folderName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** Old session items → timeline (tool calls shown by name and main argument). */
function fromItems(items: Item[]): Entry[] {
  const out: Entry[] = [];
  const results = new Map(items.filter((i) => i.type === "tool_result").map((i) => [(i as { id: string }).id, (i as { output: string }).output]));
  for (const it of items) {
    if (it.type === "user" && it.text.startsWith("（Studio 自动提示）")) out.push({ kind: "note", text: "输出达到长度上限被截断，已自动提醒模型接着做。", tone: "warn" });
    else if (it.type === "user") out.push({ kind: "user", text: it.text });
    else if (it.type === "assistant") out.push({ kind: "assistant", text: it.text });
    else if (it.type === "summary") out.push({ kind: "note", text: "（较早的内容已压缩成摘要）" });
    else if (it.type === "tool_call") {
      let a: Record<string, unknown> = {};
      try {
        a = JSON.parse(it.args);
      } catch {}
      const arg = String(a.command ?? a.path ?? a.pattern ?? a.query ?? a.url ?? "");
      const description = it.name === "web_search" ? `搜索：${arg}` : it.name === "read_page" ? `读取：${arg.replace(/^https?:\/\//, "")}` : `${it.name}${arg ? ` ${arg}` : ""}`;
      out.push({ kind: "tool", id: it.id, tool: it.name, description, status: "done", output: results.get(it.id) });
    }
  }
  return out;
}

function Diff({ text }: { text: string }) {
  return (
    <pre className="diff">
      {text
        .split("\n")
        .filter((l) => !l.startsWith("===") && !l.startsWith("+++") && !l.startsWith("---"))
        .map((l, i) => (
          <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}>
            {l || " "}
          </div>
        ))}
    </pre>
  );
}

function ToolRow({ e }: { e: Extract<Entry, { kind: "tool" }> }) {
  // Diffs and live command output are shown by default; other results on click.
  const [toggled, setToggled] = useState<boolean | null>(null);
  const icon = { running: <span className="spinner sm" />, done: "✓", denied: "✗", error: "!" }[e.status];
  const body = e.diff ? <Diff text={e.diff} /> : e.live || e.output ? <pre className="out">{(e.output ?? e.live ?? "").slice(-20000)}</pre> : null;
  const open = toggled ?? (!!e.diff || (e.status === "running" && !!e.live));
  return (
    <div className={`tool ${e.status}`}>
      <div className="tool-head" onClick={() => body && setToggled(!open)}>
        <span className="tool-ic">{icon}</span>
        <span className="tool-desc">{e.description}</span>
        {e.diff && e.output && <span className="tool-sum">{/（([^（）]+)）$/.exec(e.output)?.[1]}</span>}
        {e.status === "denied" && <span className="tag warn">未执行</span>}
        {body && <span className="caret">{open ? "▾" : "▸"}</span>}
      </div>
      {open && body}
    </div>
  );
}

export function CodeView({ models, onSpent }: { models: ModelInfo[]; onSpent: () => void }) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [folder, setFolder] = useState<string | null>(null);
  const [model, setModel] = useModel(models, "code.model", ["gpt-6.1-sol"]);
  // Pictures (docs/13): the agent's generate_image uses this model; "" = none (it draws with code).
  const media = useMediaModels(models);
  const imageModels = media.list.filter((m) => m.kind === "image");
  const [image, setImage] = useMediaChoice(imageModels, "code.image", PREFERRED_IMAGE, true);
  // Permission: 自动 by default (0.5.0), then whatever the user chose last time.
  const [mode, setModeState] = useState<Mode>(() => {
    const m = localStorage.getItem("code.mode");
    return isMode(m) ? m : "auto";
  });
  const setMode = (m: Mode) => {
    setModeState(m);
    localStorage.setItem("code.mode", m);
  };
  // Cost limit: none by default (0.5.0); optional under 高级设置. "" = no limit.
  const [budget, setBudget] = useState(() => localStorage.getItem("code.budget") ?? "");
  const rememberBudget = (v: string) => {
    setBudget(v);
    localStorage.setItem("code.budget", v);
  };
  // Web search: on by default, then whatever the user chose last time (separate from chat's).
  const [web, setWebPref] = useState(() => localStorage.getItem("code.web") !== "0");
  const rememberWeb = (v: boolean) => {
    setWebPref(v);
    localStorage.setItem("code.web", v ? "1" : "0");
  };
  const [s, setS] = useState<Session | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [plan, setPlan] = useState<Plan>([]);
  const [running, setRunning] = useState(false);
  const [ask, setAsk] = useState<ApprovalAsk | null>(null);
  const [budgetAsk, setBudgetAsk] = useState<BudgetAsk | null>(null);
  // 全权 waits for the confirmation (docs/20); 对外操作 of this session.
  const [confirmFull, setConfirmFull] = useState<null | (() => void)>(null);
  const [external, setExternal] = useState<ExternalOp[]>([]);
  const [showExternal, setShowExternal] = useState(false);
  const pickMode = (m: Mode, apply: () => void) => (m === "full" ? setConfirmFull(() => apply) : apply());
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [flash, setFlash] = useState("");
  const sid = useRef<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  sid.current = s?.id ?? null;

  const loadSessions = () => call<SessionSummary[]>("code:sessions").then(setSessions, () => {});
  useEffect(() => {
    loadSessions();
  }, []);
  const scroll = useFollow(end, [entries, ask], s?.id);

  useEffect(() => {
    const offs = [
      on<CodeEvent>("code:event", ({ id, event: e }) => {
        if (id !== sid.current) return;
        if (e.type === "usage") return setS((x) => (x ? { ...x, cost: e.costUsd, usage: e.total } : x));
        if (e.type === "plan") return setPlan(e.steps);
        if (e.type === "external") return setExternal((x) => [...x, e.op]);
        setEntries((list) => {
          const l = [...list];
          const last = l[l.length - 1];
          const closeText = () => {
            if (last?.kind === "assistant" && last.open) l[l.length - 1] = { ...last, open: false };
          };
          if (e.type === "user_added") {
            // A message typed during the task has now reached the assistant.
            const i = l.findIndex((x) => x.kind === "user" && x.queued && x.text === e.text);
            if (i >= 0) l[i] = { kind: "user", text: e.text };
          } else if (e.type === "text") {
            if (last?.kind === "assistant" && last.open) l[l.length - 1] = { ...last, text: last.text + e.delta };
            else l.push({ kind: "assistant", text: e.delta, open: true });
          } else if (e.type === "searching") {
            closeText();
            l.push({ kind: "note", text: "搜索网页…" });
          } else if (e.type === "tool_start") {
            closeText();
            l.push({ kind: "tool", id: e.id, tool: e.tool, description: e.description, status: "running" });
          } else if (e.type === "tool_output") {
            const i = l.findLastIndex((x) => x.kind === "tool" && x.id === e.id);
            if (i >= 0) {
              const t = l[i] as Extract<Entry, { kind: "tool" }>;
              l[i] = { ...t, live: ((t.live ?? "") + e.chunk).slice(-40000) };
            }
          } else if (e.type === "tool_end") {
            const i = l.findLastIndex((x) => x.kind === "tool" && x.id === e.id);
            const status = e.denied ? "denied" : e.error ? "error" : "done";
            if (i >= 0) l[i] = { ...(l[i] as Extract<Entry, { kind: "tool" }>), status, output: e.output, diff: e.diff, live: undefined };
            else l.push({ kind: "tool", id: e.id, tool: e.tool, description: e.tool, status, output: e.output, diff: e.diff });
          } else if (e.type === "retry") {
            // The step is run again from the start: its half-shown answer would be repeated, so drop it.
            if (last?.kind === "assistant" && last.open) l.pop();
            l.push({ kind: "note", text: `连接中断（${e.error}），${e.waitSec} 秒后自动重试（第 ${e.attempt}/${e.of} 次）`, tone: "warn" });
          } else if (e.type === "compacted") {
            closeText();
            l.push({ kind: "note", text: `上下文较长，已把较早的内容压缩成摘要（${e.before} → ${e.after} 条）` });
          } else if (e.type === "done") {
            closeText();
            if (e.stopped === "budget") l.push({ kind: "note", text: "已达到费用上限，任务暂停。可以继续发消息让它接着做。", tone: "warn" });
            if (e.stopped === "steps") l.push({ kind: "note", text: "已达到步数上限，任务暂停。发「继续」可以接着做。", tone: "warn" });
            if (e.stopped === "repeat") l.push({ kind: "note", text: "助手连续多次重复同一个操作，可能卡住了，已暂停。可以发消息给它新的提示，或发「继续」。", tone: "warn" });
            // Messages typed after the last step stay in the conversation for the next task.
            for (let i = 0; i < l.length; i++) if (l[i].kind === "user" && (l[i] as { queued?: boolean }).queued) l[i] = { kind: "user", text: (l[i] as { text: string }).text };
            if (e.stopped === "length") l.push({ kind: "note", text: "模型连续几次输出到长度上限（多半是思考太长）还没开始做事，已暂停。发「继续」让它接着做，或换一个模型。", tone: "warn" });
            if (e.stopped === "aborted") l.push({ kind: "note", text: "已停止。", tone: "warn" });
          } else if (e.type === "error") {
            closeText();
            l.push({ kind: "note", text: `出错：${e.message}`, tone: "error" });
          }
          return l;
        });
      }),
      on<ApprovalAsk>("code:approval", (a) => a.id === sid.current && setAsk(a)),
      on<BudgetAsk>("code:budget", (b) => b.id === sid.current && setBudgetAsk(b)),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  async function start(resume?: string) {
    setError("");
    try {
      const limit = Number(budget);
      const r = await call<CodeStart & { image: string | null }>("code:start", resume ? { resume, web, mode, budget: limit > 0 ? limit : undefined, image: image || null } : { root: folder, model, mode, budget: limit > 0 ? limit : undefined, web, image: image || null });
      setS({ id: r.id, root: r.root, title: r.title, model: r.model, mode: r.mode, web: r.web, image: r.image, cost: r.cost, usage: r.usage });
      setEntries(fromItems(r.items));
      setExternal(r.external ?? []);
      setPlan([]);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function close() {
    if (s) await call("code:close", s.id).catch(() => {});
    setS(null);
    setEntries([]);
    setPlan([]);
    setAsk(null);
    loadSessions();
  }
  async function send() {
    scroll.follow();
    const t = text.trim();
    if (!t || !s) return;
    setText("");
    setError("");
    if (running) {
      // Steer without stopping: the assistant reads it before its next step (0.5.0).
      setEntries((l) => [...l, { kind: "user", text: t, queued: true }]);
      const ok = await call<boolean>("code:inject", s.id, t).catch(() => false);
      if (ok) return;
      setEntries((l) => l.filter((x) => !(x.kind === "user" && x.queued && x.text === t)));
      // The task ended in the meantime: send it as a new message below.
    }
    setEntries((l) => [...l, { kind: "user", text: t }]);
    setRunning(true);
    try {
      await call("code:send", s.id, t);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
      setAsk(null);
      onSpent();
    }
  }
  function answer(a: "yes" | "always" | "no") {
    if (!ask) return;
    call("code:approve", ask.reqId, a);
    setAsk(null);
  }
  async function revertPush(at: number) {
    if (!s) return;
    try {
      const r = await call<{ message: string; external: ExternalOp[] }>("code:revert-push", s.id, at);
      setExternal(r.external);
      setFlash(r.message);
    } catch (e) {
      setFlash((e as Error).message);
    }
    setTimeout(() => setFlash(""), 5000);
  }
  async function undo(all: boolean) {
    if (!s) return;
    const msg = await call<string>("code:undo", s.id, all).catch((e) => (e as Error).message);
    setFlash(msg);
    setTimeout(() => setFlash(""), 3000);
  }
  async function change(o: { model?: string; mode?: Mode; web?: boolean; image?: string | null }) {
    if (!s) return;
    if (typeof o.web === "boolean") rememberWeb(o.web);
    if (o.image !== undefined) setImage(o.image ?? "-");
    if (o.mode) {
      setMode(o.mode);
      // Switching up while a command waits for approval answers it when the new mode would not have asked.
      if (o.mode === "auto" && ask && !ask.reason) answer("yes");
      if (o.mode === "full" && ask && !/读过网页/.test(ask.reason ?? "")) answer("yes");
    }
    const r = await call<{ model: string; mode: Mode; web: boolean }>("code:set", s.id, o);
    setS({ ...s, ...r, ...(o.image !== undefined ? { image: o.image } : {}) });
  }

  // ── Start screen ──
  if (!s)
    return (
      <div className="start">
        <div className="start-card">
          <div className="start-head">
            <h2>编程助手</h2>
            <p className="muted">选一个项目文件夹，用中文描述任务。{mode === "full" ? "全权模式下助手也能读写文件夹以外的文件，项目里的改动可以撤销。" : "助手在这个文件夹里干活，改动都可以撤销；要用到别的文件夹时会先问你。"}</p>
          </div>
          <button className={`pick ${folder ? "chosen" : ""}`} onClick={async () => setFolder((await call<string | null>("code:pick-folder")) ?? folder)}>
            <span className="pick-ic">📁</span>
            <span className="pick-text">
              <b>{folder ? folderName(folder) : "选择项目文件夹"}</b>
              <span className="muted small">{folder ?? (mode === "full" ? "助手从这个文件夹开始工作" : "助手只会在这个文件夹里读写")}</span>
            </span>
            <span className="pick-go">{folder ? "更换" : "选择…"}</span>
          </button>
          <div className="field">
            <label>模型</label>
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              <ModelOptions models={models} prices />
            </select>
          </div>
          <div className="field">
            <label>权限</label>
            <div className="modes">
              {MODES.map((x) => (
                <button key={x.v} className={`mode-card ${mode === x.v ? "on" : ""} ${x.v}`} onClick={() => pickMode(x.v, () => setMode(x.v))}>
                  <b>{x.label}</b>
                  {x.hint && <span>{x.hint}</span>}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <label>生图模型</label>
            <select value={image} onChange={(e) => setImage(e.target.value || "-")} title="助手需要图片（游戏素材、图标、插图）时用它生成，存进项目文件夹">
              <option value="">不生图（需要图时用代码画）</option>
              <MediaOptions models={imageModels} />
            </select>
            <div className="muted small">
              {image
                ? `做游戏、网页需要图片时由助手生成并存进项目。「自动」权限下每条消息前 4 张不问，再多会先问你${imageModels.find((m) => m.id === image)?.source === "tokenly" ? "（每张约 $0.05，扣 Tokenly 余额）" : "（费用计入你的服务商账户）"}。`
                : imageModels.length
                  ? "不生图时，助手会用 Canvas、SVG 等代码画图。"
                  : "登录 Tokenly，或在「服务商」里添加带生图模型的平台后可以选。"}
            </div>
          </div>
          {(() => {
            const w = webInfo(models.find((x) => x.id === model));
            return (
              <label className={`switch-row ${w.can ? "" : "off"}`} title={w.title}>
                <span className="switch-text">
                  <b>联网搜索</b>
                  <span className="muted small">{w.can ? `查文档、报错和最新版本时搜索网页${w.by ? `（${w.by}）` : ""}` : w.title}</span>
                </span>
                <input type="checkbox" className="switch" checked={web && w.can} disabled={!w.can} onChange={(e) => rememberWeb(e.target.checked)} />
              </label>
            );
          })()}
          <details className="advanced">
            <summary>高级设置{Number(budget) > 0 ? `（费用上限 $${Number(budget)}）` : ""}</summary>
            <div className="field">
              <label>单次会话费用上限（美元）</label>
              <div className="row">
                <input className="input" type="number" min={0} step={0.5} placeholder="不限" value={budget} onChange={(e) => rememberBudget(e.target.value)} />
                {Number(budget) > 0 && (
                  <button className="link" onClick={() => rememberBudget("")}>
                    改回不限
                  </button>
                )}
              </div>
              <div className="muted small">留空 = 不限。设置后，花费到这个数会先暂停问你，可以选择继续。</div>
            </div>
          </details>
          {error && <div className="error">{error}</div>}
          <button className="btn wide" disabled={!folder} onClick={() => start()}>
            开始
          </button>
        </div>
        {sessions.length > 0 && (
          <div className="recent">
            <div className="h3">最近的会话（只保存在本机）</div>
            {sessions.map((x) => (
              <div key={x.id} className="item" onClick={() => start(x.id)}>
                <div className="t">{x.title || "（无标题）"}</div>
                <div className="muted small">
                  {folderName(x.root)} · {new Date(x.updatedAt).toLocaleString("zh-CN")} · {spend(x.costUsd, x.usage, isOwn(x.model))}
                </div>
                <button
                  className="x"
                  title="删除"
                  onClick={async (e) => {
                    e.stopPropagation();
                    await call("code:delete-session", x.id);
                    loadSessions();
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        {confirmFull && (
          <FullConfirm
            onYes={() => {
              confirmFull();
              setConfirmFull(null);
            }}
            onNo={() => setConfirmFull(null)}
          />
        )}
      </div>
    );

  // ── Session ──
  return (
    <section className="pane">
      <header className="bar">
        <button className="link" onClick={close} title="结束并返回">
          ←
        </button>
        <button className="folder" onClick={() => call("code:open-folder", s.id)} title={s.root}>
          📁 {folderName(s.root)}
        </button>
        <select value={s.model} onChange={(e) => change({ model: e.target.value })} title="切换后从下一步开始使用">
          <ModelOptions models={models} />
        </select>
        <div className="seg sm">
          {MODES.map((x) => (
            <button key={x.v} className={`${s.mode === x.v ? "on" : ""} ${x.v}`} onClick={() => s.mode !== x.v && pickMode(x.v, () => change({ mode: x.v }))} title={`${x.hint ? x.hint + "（" : "（"}运行中也可以切换，下一步生效）`}>
              {x.label}
            </button>
          ))}
        </div>
        {(() => {
          const w = webInfo(models.find((x) => x.id === s.model));
          return (
            <label className={`toggle sm ${w.can ? "" : "off"}`} title={w.title}>
              <input type="checkbox" checked={s.web && w.can} disabled={!w.can} onChange={(e) => change({ web: e.target.checked })} /> 联网
            </label>
          );
        })()}
        {imageModels.length > 0 && (
          <select className="sm" value={s.image ?? ""} onChange={(e) => change({ image: e.target.value || null })} title="生图模型：助手需要图片时用它生成（下一步生效）">
            <option value="">🎨 不生图</option>
            <MediaOptions models={imageModels} />
          </select>
        )}
        <div className="grow" />
        <span className="cost" title={isOwn(s.model) ? "本会话用量（你自己的 key，费用由服务商计）" : "本会话累计费用"}>
          {spend(s.cost, s.usage, isOwn(s.model))}
        </span>
        {external.length > 0 && (
          <button className="btn ghost sm" onClick={() => setShowExternal(true)} title="推送、部署、发布、上传">
            对外操作 {external.length}
          </button>
        )}
        <button className="btn ghost sm" onClick={() => undo(false)} disabled={running}>
          撤销上一步
        </button>
        <button className="btn ghost sm" onClick={() => undo(true)} disabled={running}>
          全部撤销
        </button>
      </header>
      {flash && <div className="flash">{flash}</div>}
      <div className="scroll">
        {!entries.length && <div className="empty">描述你想做的事，比如「修复登录页在手机上错位的问题」或「给 utils 加单元测试」。</div>}
        {plan.length > 0 && (
          <div className="plan">
            {plan.map((p, i) => (
              <div key={i} className={p.status}>
                {p.status === "completed" ? "✓" : p.status === "in_progress" ? "›" : "○"} {p.step}
              </div>
            ))}
          </div>
        )}
        {entries.map((e, i) =>
          e.kind === "user" ? (
            <div key={i} className="msg user">
              <div className={`bubble ${e.queued ? "queued" : ""}`}>{e.text}</div>
              {e.queued && <div className="muted small queued-hint">助手做完当前这一步就会看到</div>}
            </div>
          ) : e.kind === "assistant" ? (
            <div key={i} className="msg assistant">
              <Markdown text={e.text} />
            </div>
          ) : e.kind === "tool" ? (
            <ToolRow key={i} e={e} />
          ) : (
            <div key={i} className={`note ${e.tone ?? ""}`}>
              {e.text}
            </div>
          ),
        )}
        {running && !ask && !budgetAsk && (
          <div className="working">
            <span className="spinner sm" /> 工作中…
          </div>
        )}
        <ToLatest {...scroll} />
        <div ref={end} />
      </div>
      {ask && (
        <div className={`approval ${ask.reason ? "danger" : ""}`}>
          <div className="what">
            <b>需要你确认</b>
            {ask.reason && <span className="tag bad">{ask.reason}</span>}
            <div className="desc">{ask.command ? <code>{ask.command}</code> : ask.description}</div>
          </div>
          <div className="row">
            <button className="btn" onClick={() => answer("yes")}>
              允许
            </button>
            {(ask.canAlways ?? (!ask.reason || ask.folders?.length)) && (
              <button className="btn ghost" onClick={() => answer("always")} title={ask.folders?.length ? "本次会话里这些文件夹不再询问（删除等危险操作仍会问）" : "本次会话里同类操作不再询问"}>
                {ask.folders?.length ? "本次都允许这些文件夹" : "本次都允许"}
              </button>
            )}
            <button className="btn ghost" onClick={() => answer("no")}>
              拒绝
            </button>
          </div>
        </div>
      )}
      {budgetAsk && (
        <div className="approval">
          <div className="what">
            <b>本会话已花费 {usd(budgetAsk.spent)}，达到费用上限</b>
          </div>
          <div className="row">
            <button
              className="btn"
              onClick={() => {
                call("code:budget-answer", budgetAsk.reqId, true);
                setBudgetAsk(null);
              }}
            >
              继续
            </button>
            <button
              className="btn ghost"
              onClick={() => {
                call("code:budget-answer", budgetAsk.reqId, false);
                setBudgetAsk(null);
              }}
            >
              暂停
            </button>
          </div>
        </div>
      )}
      {error && <div className="error inline">{error}</div>}
      <footer className="composer">
        <textarea
          value={text}
          placeholder={running ? "助手正在工作，可以随时补充或纠正，Enter 发送" : "描述任务，Enter 发送，Shift+Enter 换行"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        <div className="composer-btns">
          <button className="btn" onClick={send} disabled={!text.trim()}>
            发送
          </button>
          {running && (
            <button className="btn danger" onClick={() => call("code:abort", s.id)}>
              停止
            </button>
          )}
        </div>
      </footer>
      {confirmFull && (
          <FullConfirm
            onYes={() => {
              confirmFull();
              setConfirmFull(null);
            }}
            onNo={() => setConfirmFull(null)}
          />
        )}
      {showExternal && <ExternalList ops={external} onRevert={revertPush} onClose={() => setShowExternal(false)} />}
    </section>
  );
}
