import { useEffect, useRef, useState } from "react";
import { ToLatest, useFollow } from "./follow.tsx";
import { call, on, usd, type Item, type ModelInfo, type SessionSummary } from "./bridge.ts";
import { Markdown } from "./Markdown.tsx";
import { isOwn, ModelOptions, spend, useModel } from "./Models.tsx";

/** Office mode (docs/06 C, docs/08): pick a folder, describe the job, get Excel / Word / PPT back. */

type OfficeEvent =
  | { type: "text"; delta: string }
  | { type: "python"; code: string }
  | { type: "python_done"; output: string; error: boolean; files: string[] }
  | { type: "ask"; question: string; options?: string[] }
  | { type: "report"; output: string }
  | { type: "guard"; where: "answer" | "report"; numbers: string[] }
  | { type: "usage"; usd: number; total: { input: number; output: number; cost?: number } }
  | { type: "revise"; reason: "recheck" | "guard" }
  | { type: "action"; label: string; output?: string; error?: boolean };
type Start = {
  id: string;
  folder: string;
  files: string[];
  bytes: number;
  skipped: { path: string; why: string }[];
  startMs: number;
  items: Item[];
  outputs: Output[];
  outDir: string | null;
  cost: number;
  model: string;
  usage?: { input: number; output: number; cost?: number };
  office?: { web: boolean; organize: boolean; vision: string | null; changes: Change[] };
};
type Change = { stamp: string; count: number; undone: boolean; reason?: string };
type Organize = { id: string; reqId: string; reason: string; ops: string[] };
type Preview = { file: Output; html: string; pages: number; kind: string; report: string };
type Output = { name: string; path: string };
type Entry =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; open?: boolean }
  | { kind: "draft"; text: string; reason: "recheck" | "guard" }
  | { kind: "step"; title: string; code: string; output?: string; error?: boolean; running: boolean }
  | { kind: "note"; text: string; tone?: "warn" | "ok" }
  | { kind: "outputs"; files: Output[]; dir: string | null }
  | { kind: "changed"; stamp: string; count: number; reason: string; undone?: boolean };
type Ask = { id: string; reqId: string; question: string; options?: string[] };

/** Ready-made jobs (docs/06 C3): one click fills the request. */
const SCENES = [
  { title: "数据汇总分析", hint: "多表合并、分组汇总、趋势与异常识别", text: "请合并这些表格，按主要维度进行汇总分析，识别变化最大的项目与异常数据，输出带图表的 Excel，并附数据处理说明。" },
  { title: "对账核对", hint: "两份清单逐条比对，标注差异与疑点", text: "请将这两份清单逐条核对，分别列出已匹配、未匹配与存疑的记录，输出对账结果 Excel。" },
  { title: "信息提取", hint: "合同、发票、简历等关键字段汇总成台账", text: "请提取文件夹内每份文件的关键信息，汇总为一张 Excel 台账，逐行注明来源文件；无法确认的字段留空并标注。" },
  { title: "文档研读", hint: "多份 Word / PDF 要点提炼与综述", text: "请研读这些文档，提炼核心观点、关键数据与主要分歧，形成一份综述报告（Word），并注明出处。" },
  { title: "报告撰写", hint: "基于会议纪要与数据生成周报、月报", text: "请根据这些材料撰写一份面向管理层的周报（Word），篇幅一至两页，结论先行，数据准确。" },
  { title: "汇报演示", hint: "数据分析并生成汇报 PPT 与配套报告", text: "请分析这些数据，制作一份面向管理层的汇报 PPT，并生成配套的 Word 报告。" },
];

/** What a run_python step is doing, for people who do not read code: its first comment, else a generic label. */
function stepTitle(code: string) {
  const c = code.split("\n").map((l) => l.trim()).find((l) => l.startsWith("#"));
  // Only a Chinese comment is shown as is; an English one gets the generic label below.
  if (c && /[一-鿿]/.test(c)) return c.replace(/^#+\s*/, "").slice(0, 60);
  if (/to_excel|ExcelWriter|xlsxwriter/.test(code)) return "生成 Excel";
  if (/Document\(|\.docx/.test(code)) return "生成 Word";
  if (/read_excel|read_csv|PdfReader|Document\(/.test(code)) return "读取文件";
  return "数据计算";
}
/** Steps that are not Python (看图, 搜索, 整理…) look like the other steps; their output is what they found. */
const actionStep = (label: string, output?: string, error?: boolean): Entry => ({ kind: "step", title: label, code: "", output, error, running: output === undefined });

/** Saved jobs (「存为常用任务」): kept on this computer. */
type Saved = { title: string; text: string };
const loadSaved = (): Saved[] => {
  try {
    return JSON.parse(localStorage.getItem("office.saved") ?? "[]");
  } catch {
    return [];
  }
};

/** A pasted / dropped picture → base64 for office:add-image. */
const fileToB64 = (f: File) =>
  new Promise<{ mime: string; data: string }>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve({ mime: f.type, data: String(r.result).replace(/^data:[^,]*,/, "") });
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });

const ACTION_LABEL: Record<string, (a: Record<string, unknown>) => string> = {
  read_image: (a) => `看图：${String(a.path ?? "").replace(/^\/work\/in\/[^/]+\//, "")}`,
  web_search: (a) => `搜索：${String(a.query ?? "")}`,
  read_page: (a) => `读取网页：${String(a.url ?? "")}`,
  export_pdf: (a) => `导出 PDF：${String(a.file ?? "")}`,
  organize_files: (a) => `整理文件：${String(a.reason ?? "")}`,
};

const folderName = (p: string) => p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

/** A saved task's conversation → the timeline (system checks and the file overview are left out). */
function fromItems(items: Item[], outputs: Output[], outDir: string | null): Entry[] {
  const out: Entry[] = [];
  const results = new Map(items.filter((i) => i.type === "tool_result").map((i) => [(i as { id: string }).id, (i as { output: string }).output]));
  for (const it of items) {
    if (it.type === "user") {
      if (/^系统(核对|复核)/.test(it.text)) {
        // The answer before a recheck / number check was a draft: folded away, as during the task.
        const i = out.findLastIndex((x) => x.kind === "assistant");
        if (i >= 0 && !/^系统核对：问题/.test(it.text)) out[i] = { kind: "draft", text: (out[i] as { text: string }).text, reason: it.text.startsWith("系统复核") ? "recheck" : "guard" };
        continue;
      }
      out.push({ kind: "user", text: it.text.split("\n\n---\n")[0] });
    } else if (it.type === "assistant") out.push({ kind: "assistant", text: it.text });
    else if (it.type === "tool_call") {
      let a: Record<string, unknown> = {};
      try {
        a = JSON.parse(it.args);
      } catch {}
      const result = results.get(it.id) ?? "";
      if (it.name === "run_python" || it.name === "recheck_python") out.push({ kind: "step", title: stepTitle(String(a.code ?? "")), code: String(a.code ?? ""), output: result, running: false });
      else if (it.name === "ask_user" && result.startsWith("用户回答：")) out.push({ kind: "note", text: `已确认：${result.slice(5)}` });
      else if ((it.name === "make_report" || it.name === "update_report_page") && result.startsWith("已生成")) out.push({ kind: "note", text: result, tone: "ok" });
      else if (it.name === "remember") out.push({ kind: "note", text: `已记住：${String(a.fact ?? "")}`, tone: "ok" });
      else if (ACTION_LABEL[it.name]) out.push(actionStep(ACTION_LABEL[it.name](a), result, /^(看图失败|导出失败|没有执行|搜索失败)/.test(result)));
    }
  }
  if (outputs.length) out.push({ kind: "outputs", files: outputs, dir: outDir });
  return out;
}

const kb = (n: number) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

function Step({ e }: { e: Extract<Entry, { kind: "step" }> }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`tool ${e.error ? "retried" : "done"}`}>
      <div className="tool-head" onClick={() => setOpen(!open)}>
        <span className="tool-ic">{e.running ? <span className="spinner sm" /> : e.error ? "↻" : "✓"}</span>
        <span className="tool-desc office">{e.title}</span>
        {e.error && !e.running && <span className="tag retry">已自动重试</span>}
        <span className="caret">{open ? "▾" : "▸"}</span>
      </div>
      {open && (
        <div className="step-body">
          {e.code && (
            <>
              <div className="muted small">代码</div>
              <pre className="out">{e.code}</pre>
            </>
          )}
          {e.output !== undefined && (
            <>
              <div className="muted small">结果</div>
              <pre className="out">{e.output.slice(-8000)}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function OfficeView({ models, onSpent }: { models: ModelInfo[]; onSpent: () => void }) {
  const [folder, setFolder] = useState<string | null>(null);
  // Default: the model that got every office eval task right at the lowest cost (docs/08).
  const [model, setModel] = useModel(models, "office.model", ["gpt-6.1-terra", "claude-sonnet-5.5"]);
  // Cost limit: none by default (0.5.0); optional under 高级设置. "" = no limit.
  const [budgetText, setBudgetText] = useState(() => localStorage.getItem("office.budget") ?? "");
  const rememberBudget = (v: string) => {
    setBudgetText(v);
    localStorage.setItem("office.budget", v);
  };
  const budget = Number(budgetText) > 0 ? Number(budgetText) : undefined;
  const [s, setS] = useState<Start | null>(null);
  const [cost, setCost] = useState(0);
  const [usage, setUsage] = useState<{ input: number; output: number; cost?: number } | undefined>(undefined);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [running, setRunning] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [other, setOther] = useState("");
  const [budgetAsk, setBudgetAsk] = useState<{ reqId: string; spent: number } | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [history, setHistory] = useState<SessionSummary[]>([]);
  // docs/18: web search and changing the folder are per task, off unless turned on; the picture model and preferences are kept.
  const [web, setWeb] = useState(() => localStorage.getItem("office.web") === "1");
  const [organizeOn, setOrganizeOn] = useState(false);
  const [vision, setVision] = useState(() => localStorage.getItem("office.vision") ?? "");
  const [notes, setNotes] = useState("");
  const [notesDirty, setNotesDirty] = useState(false);
  const [saved, setSaved] = useState<Saved[]>(loadSaved);
  const [organize, setOrganize] = useState<Organize | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewBusy, setPreviewBusy] = useState("");
  const [pageEdit, setPageEdit] = useState({ page: "", text: "" });
  const [pasted, setPasted] = useState<string[]>([]);
  const keepSaved = (list: Saved[]) => {
    setSaved(list);
    localStorage.setItem("office.saved", JSON.stringify(list));
  };
  useEffect(() => {
    call<string>("office:notes-get").then(setNotes, () => {});
  }, []);
  const loadHistory = () => call<SessionSummary[]>("office:sessions").then(setHistory, () => {});
  useEffect(() => {
    loadHistory();
  }, []);
  const sid = useRef<string | null>(null);
  /** The reply to office:send has arrived: streamed text after it is a late copy of what the reply holds. */
  const settled = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  sid.current = s?.id ?? null;
  const chosen = model;

  const scroll = useFollow(end, [entries, ask], s?.id);
  useEffect(() => {
    const offs = [
      on<{ id: string; event: OfficeEvent }>("office:event", ({ id, event: e }) => {
        if (id !== sid.current) return;
        if (e.type === "usage") {
          setUsage(e.total);
          return setCost(e.usd);
        }
        setEntries((list) => {
          const l = [...list];
          const last = l[l.length - 1];
          const close = () => {
            if (last?.kind === "assistant" && last.open) l[l.length - 1] = { ...last, open: false };
          };
          if (e.type === "text") {
            if (settled.current) return list;
            if (last?.kind === "assistant" && last.open) l[l.length - 1] = { ...last, text: last.text + e.delta };
            else l.push({ kind: "assistant", text: e.delta, open: true });
          } else if (e.type === "revise") {
            // The answer so far is a draft: fold it away, the revised one follows.
            const i = l.findLastIndex((x) => x.kind === "assistant");
            if (i >= 0) l[i] = { kind: "draft", text: (l[i] as { text: string }).text, reason: e.reason };
            l.push({ kind: "note", text: e.reason === "recheck" ? "正在从原始文件独立复核核心数据…" : "正在按数据校验结果修正结论…" });
          } else if (e.type === "python") {
            close();
            l.push({ kind: "step", title: stepTitle(e.code), code: e.code, running: true });
          } else if (e.type === "python_done") {
            const i = l.findLastIndex((x) => x.kind === "step" && x.running);
            if (i >= 0) l[i] = { ...(l[i] as Extract<Entry, { kind: "step" }>), running: false, output: e.output, error: e.error };
          } else if (e.type === "report") {
            close();
            l.push({ kind: "note", text: e.output.startsWith("已生成") ? e.output : `汇报内容未通过校验，正在修改：${e.output}`, tone: e.output.startsWith("已生成") ? "ok" : "warn" });
          } else if (e.type === "action") {
            close();
            // The finished action replaces its running line (same label).
            const i = l.findLastIndex((x) => x.kind === "step" && x.running && x.title === e.label);
            if (e.output === undefined) {
              if (i < 0) l.push(actionStep(e.label));
            } else if (i >= 0) l[i] = actionStep(e.label, e.output, e.error);
            else if (e.label.startsWith("记住：")) l.push({ kind: "note", text: e.label.replace("记住：", "已记住："), tone: "ok" });
            else l.push(actionStep(e.label, e.output, e.error));
          } else if (e.type === "guard") {
            close();
            l.push({ kind: "note", text: `数据校验：${e.where === "report" ? "汇报内容" : "结论"}中有 ${e.numbers.length} 个数值未在计算结果中找到（${e.numbers.slice(0, 5).join("、")}${e.numbers.length > 5 ? "…" : ""}），已要求重新核对。`, tone: "warn" });
          }
          return l;
        });
      }),
      on<Ask>("office:ask", (q) => {
        if (q.id === sid.current) setAsk(q);
      }),
      on<{ id: string; reqId: string; spent: number }>("office:budget", (b) => {
        if (b.id === sid.current) setBudgetAsk(b);
      }),
      on<Organize>("office:organize", (o) => {
        if (o.id === sid.current) setOrganize(o);
      }),
      on<{ id: string; stamp: string; count: number; reason: string }>("office:changed", (c) => {
        if (c.id === sid.current) setEntries((l) => [...l, { kind: "changed", stamp: c.stamp, count: c.count, reason: c.reason }]);
      }),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  async function start(resume?: string) {
    if (!folder && !resume) return;
    setError("");
    setStarting(true);
    try {
      const r = await call<Start>("office:start", resume ? { resume, budget } : { folder, model: chosen, budget, web, organize: organizeOn, vision: vision || undefined });
      setS(r);
      setCost(r.cost ?? 0);
      setUsage(r.usage);
      if (resume) {
        const changes: Entry[] = (r.office?.changes ?? []).map((c) => ({ kind: "changed", stamp: c.stamp, count: c.count, reason: "", undone: c.undone }));
        setEntries([{ kind: "note", text: `已重新载入「${folderName(r.folder)}」中的 ${r.files.length} 个文件，可以继续这个任务。` }, ...fromItems(r.items, r.outputs, r.outDir), ...changes]);
        return;
      }
      setEntries([
        { kind: "note", text: `已载入「${r.folder.split(/[\\/]/).pop()}」中的 ${r.files.length} 个文件（${kb(r.bytes)}）。${r.office?.organize ? "已允许整理/修改原文件：每次改动前会列出清单请你确认，被替换的文件自动备份，可一键撤销。" : "原文件仅读取、不做修改。"}交付文件将保存至该文件夹下的「Tokenly 输出」。${r.office?.web ? "已开启联网搜索。" : ""}` + (r.skipped.length ? ` 未载入 ${r.skipped.length} 个：${r.skipped.slice(0, 3).map((x) => `${x.path}（${x.why}）`).join("、")}` : "") },
      ]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }
  async function close() {
    if (s) await call("office:close", s.id).catch(() => {});
    loadHistory();
    setS(null);
    setEntries([]);
    setAsk(null);
    setBudgetAsk(null);
    setOrganize(null);
    setPreview(null);
    setPasted([]);
  }
  async function send(t = text) {
    scroll.follow();
    const msg = t.trim();
    if ((!msg && !pasted.length) || !s || running) return;
    const shots = pasted;
    setPasted([]);
    setText("");
    setError("");
    const full = shots.length ? `${msg || "请看我粘贴的截图。"}\n\n（我粘贴了截图：${shots.join("、")}，用 read_image 查看）` : msg;
    setEntries((l) => [...l, { kind: "user", text: shots.length ? `${msg}${msg ? "\n" : ""}📎 ${shots.join("、")}` : msg }]);
    settled.current = false;
    setRunning(true);
    try {
      const r = await call<{ answer: string; stopped: string | null; usd: number; outputs: Output[]; outDir: string | null }>("office:send", s.id, full);
      setCost(r.usd);
      settled.current = true; // text still in flight after the reply is already in r.answer
      setEntries((l) => {
        const out = l.map((x) => (x.kind === "assistant" && x.open ? { ...x, open: false } : x));
        // The final answer replaces what was streamed during the last round (completing it when its end was still in flight).
        const ans = r.answer.trim();
        const i = out.findLastIndex((x) => x.kind === "assistant");
        const streamed = i >= 0 ? (out[i] as { text: string }).text.trim() : "";
        if (ans && streamed && streamed !== ans && ans.startsWith(streamed)) out[i] = { kind: "assistant", text: r.answer };
        else if (ans && !out.some((x) => x.kind === "assistant" && x.text.trim() === ans)) out.push({ kind: "assistant", text: r.answer });
        if (r.stopped) out.push({ kind: "note", text: r.stopped, tone: "warn" });
        if (r.outputs.length) out.push({ kind: "outputs", files: r.outputs, dir: r.outDir });
        return out;
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
      onSpent();
    }
  }
  async function addImages(files: File[]) {
    if (!s) return;
    for (const f of files.filter((x) => x.type.startsWith("image/"))) {
      try {
        const name = await call<string>("office:add-image", s.id, await fileToB64(f));
        setPasted((l) => [...l, name]);
      } catch (e) {
        setError((e as Error).message);
      }
    }
  }
  async function openPreview(f: Output) {
    if (!s) return;
    setPreviewBusy(f.path);
    setError("");
    try {
      const r = await call<Omit<Preview, "file">>("office:preview", s.id, f.path);
      setPreview({ file: f, ...r });
      setPageEdit({ page: "", text: "" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPreviewBusy("");
    }
  }
  async function exportPdf(f: Output) {
    if (!s) return;
    setPreviewBusy(f.path);
    setError("");
    try {
      const r = await call<{ outputs: Output[]; outDir: string | null; message: string }>("office:export-pdf", s.id, f.path);
      setEntries((l) => [...l, { kind: "note", text: r.message, tone: "ok" }, { kind: "outputs", files: r.outputs.filter((o) => /\.pdf$/i.test(o.name)), dir: r.outDir }]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPreviewBusy("");
    }
  }
  async function undo(stamp: string) {
    if (!s) return;
    try {
      const report = await call<string[]>("office:undo", s.id, stamp);
      setEntries((l) => [...l.map((x) => (x.kind === "changed" && x.stamp === stamp ? { ...x, undone: true } : x)), { kind: "note", text: `已撤销：${report.join("；")}`, tone: "ok" }]);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function answerOrganize(ok: boolean) {
    if (!organize) return;
    call("office:organize-answer", organize.reqId, ok);
    setEntries((l) => [...l, { kind: "note", text: ok ? `已同意整理：${organize.reason}（${organize.ops.length} 项）` : "已拒绝这次整理", tone: ok ? undefined : "warn" }]);
    setOrganize(null);
  }
  function answer(a: string) {
    if (!ask) return;
    call("office:answer", ask.reqId, a);
    setEntries((l) => [...l, { kind: "note", text: `已确认：${a}` }]);
    setAsk(null);
    setOther("");
  }

  // ── Start screen ──
  if (!s)
    return (
      <div className="start">
        <div className="start-card">
          <h2>办公助手</h2>
          <p className="muted">描述任务目标，助手将读取所选文件夹中的表格与文档，完成数据分析、信息提取与报告撰写，交付可直接使用的 Excel、Word 与 PPT。</p>
          <ul className="assure">
            <li>
              <b>结果可追溯</b>：所有数据由程序计算并逐项核对，附数据处理说明
            </li>
            <li>
              <b>关键口径需确认</b>：影响结果的取舍，先征询你的意见
            </li>
            <li>
              <b>原文件只读</b>：交付文件另存至「Tokenly 输出」，不覆盖任何文件
            </li>
          </ul>
          <div className="field">
            <label>工作文件夹</label>
            <div className="row">
              <div className={`path ${folder ? "" : "muted"}`}>{folder ?? "还没有选择"}</div>
              <button className="btn ghost" onClick={async () => setFolder((await call<string | null>("office:pick-folder")) ?? folder)}>
                选择…
              </button>
            </div>
            <div className="muted small">文件内容将发送至所选模型处理，平台不留存。请勿选择包含密码、证件等敏感信息的文件夹。</div>
          </div>
          <div>
            <div className="field">
              <label>模型</label>
              <select value={chosen} onChange={(e) => setModel(e.target.value)}>
                <ModelOptions models={models} prices />
              </select>
            </div>
          </div>
          <div className="field toggles">
            <label className="check">
              <input type="checkbox" checked={web} onChange={(e) => (setWeb(e.target.checked), localStorage.setItem("office.web", e.target.checked ? "1" : ""))} />
              联网搜索<span className="muted small">（查政策、汇率、行业数据等外部信息，注明出处）</span>
            </label>
            <label className="check">
              <input type="checkbox" checked={organizeOn} onChange={(e) => setOrganizeOn(e.target.checked)} />
              允许整理/修改原文件<span className="muted small">（改前列出清单请你确认，自动备份，可撤销；只对这次任务有效）</span>
            </label>
          </div>
          <details className="advanced">
            <summary>高级设置{budget ? `（费用上限 $${budget}）` : ""}</summary>
            <div className="field">
              <label>看图模型</label>
              <select value={vision} onChange={(e) => (setVision(e.target.value), localStorage.setItem("office.vision", e.target.value))}>
                <option value="">与任务模型相同</option>
                <ModelOptions models={models} />
              </select>
              <div className="muted small">读取图片、扫描件和截图时用的模型，必须能看图（如千问 VL / Omni、GPT、Claude）。</div>
            </div>
            <div className="field">
              <label>办公偏好（每个任务都会遵守）</label>
              <textarea className="input" rows={3} value={notes} placeholder="例如：公司名称为 XX 有限公司；金额统一用万元，保留两位小数；汇报给财务总监看。" onChange={(e) => (setNotes(e.target.value), setNotesDirty(true))} />
              {notesDirty && (
                <button className="link" onClick={() => call("office:notes-set", notes).then(() => setNotesDirty(false))}>
                  保存偏好
                </button>
              )}
              <div className="muted small">任务中说「以后都……」时，助手也会自动记到这里。</div>
            </div>
            <div className="field">
              <label>单次任务费用上限（美元）</label>
              <div className="row">
                <input className="input" type="number" min={0} step={0.5} placeholder="不限" value={budgetText} onChange={(e) => rememberBudget(e.target.value)} />
                {budget && (
                  <button className="link" onClick={() => rememberBudget("")}>
                    改回不限
                  </button>
                )}
              </div>
              <div className="muted small">留空 = 不限。设置后，花费到这个数会先暂停问你，可以选择继续。</div>
            </div>
          </details>
          {error && <div className="error">{error}</div>}
          <button className="btn wide" disabled={!folder || starting} onClick={() => start()}>
            {starting ? "正在载入文件…" : "开始任务"}
          </button>
        </div>
        {history.length > 0 && (
          <div className="recent">
            <div className="h3">最近的任务（加密保存在本机）</div>
            {history.map((x) => (
              <div key={x.id} className="item" onClick={() => !starting && start(x.id)}>
                <div className="t">{x.title || "（无标题）"}</div>
                <div className="muted small">
                  {folderName(x.root)} · {new Date(x.updatedAt).toLocaleString("zh-CN")} · {spend(x.costUsd, x.usage, isOwn(x.model))}
                </div>
                <button
                  className="x"
                  title="删除记录（不影响已交付的文件）"
                  onClick={async (e) => {
                    e.stopPropagation();
                    await call("office:delete-session", x.id);
                    loadHistory();
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );

  // ── Task ──
  return (
    <section className="pane">
      <header className="bar">
        <button className="link" onClick={close} title="结束并返回">
          ←
        </button>
        <span className="folder" title={s.folder}>
          📁 {s.folder.split(/[\\/]/).pop()}
        </span>
        <span className="muted small">{s.files.length} 个文件</span>
        <div className="grow" />
        <span className="cost" title={isOwn(s.model) ? "本任务用量（你自己的 key，费用由服务商计）" : "本任务累计费用"}>
          {spend(cost, usage, isOwn(s.model))}
        </span>
      </header>
      <div className="scroll">
        {saved.length > 0 && (
          <div className="saved-tasks">
            <span className="muted small">常用任务：</span>
            {saved.map((x, i) => (
              <span key={i} className="chip" title={x.text}>
                <button className="link" onClick={() => setText(x.text)}>
                  {x.title}
                </button>
                <button className="x" title="删除" onClick={() => keepSaved(saved.filter((_, j) => j !== i))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        {entries.length <= 1 && (
          <div className="scenes">
            {SCENES.map((x) => (
              <button key={x.title} className="scene" onClick={() => setText(x.text)}>
                <b>{x.title}</b>
                <span className="muted small">{x.hint}</span>
              </button>
            ))}
          </div>
        )}
        {entries.map((e, i) =>
          e.kind === "user" ? (
            <div key={i} className="msg user">
              <div className="bubble">{e.text}</div>
            </div>
          ) : e.kind === "assistant" ? (
            <div key={i} className="msg assistant">
              <Markdown text={e.text} />
            </div>
          ) : e.kind === "draft" ? (
            <details key={i} className="draft">
              <summary>{e.reason === "recheck" ? "初步结论（复核前）" : "初步结论（校验前）"}</summary>
              <Markdown text={e.text} />
            </details>
          ) : e.kind === "step" ? (
            <Step key={i} e={e} />
          ) : e.kind === "outputs" ? (
            <div key={i} className="outputs">
              <div className="h3">交付文件</div>
              {e.files.map((f) => (
                <div key={f.path} className="row out-file">
                  <span className="grow">{f.name}</span>
                  {/\.(xlsx|docx|pptx|csv|txt|md)$/i.test(f.name) && (
                    <button className="btn ghost sm" disabled={!!previewBusy} onClick={() => openPreview(f)}>
                      {previewBusy === f.path ? "…" : "预览"}
                    </button>
                  )}
                  {/\.(xlsx|docx|pptx)$/i.test(f.name) && (
                    <button className="btn ghost sm" disabled={!!previewBusy || running} onClick={() => exportPdf(f)}>
                      导出 PDF
                    </button>
                  )}
                  <button className="btn ghost sm" onClick={() => call("office:open", f.path)}>
                    打开
                  </button>
                  <button className="btn ghost sm" onClick={() => call("office:show", f.path)}>
                    在文件夹中显示
                  </button>
                </div>
              ))}
            </div>
          ) : e.kind === "changed" ? (
            <div key={i} className="note ok row">
              <span className="grow">
                {e.undone ? "已撤销" : "已修改文件夹"}：{e.reason || e.stamp}（{e.count} 项，备份在「Tokenly 输出/备份/{e.stamp}」）
              </span>
              {!e.undone && (
                <button className="btn ghost sm" disabled={running} onClick={() => undo(e.stamp)}>
                  撤销
                </button>
              )}
            </div>
          ) : (
            <div key={i} className={`note ${e.tone ?? ""}`}>
              {e.text}
            </div>
          ),
        )}
        {running && !ask && !budgetAsk && !organize && (
          <div className="working">
            <span className="spinner sm" /> 正在处理…
          </div>
        )}
        <ToLatest {...scroll} />
        <div ref={end} />
      </div>
      {ask && (
        <div className="approval ask">
          <div className="what">
            <b>需要你确认</b>
            <div className="desc">{ask.question}</div>
          </div>
          <div className="options">
            {(ask.options ?? []).map((o) => (
              <button key={o} className="btn ghost" onClick={() => answer(o)}>
                {o}
              </button>
            ))}
          </div>
          <div className="row">
            <input className="input grow" value={other} placeholder="或输入其他说明…" onChange={(e) => setOther(e.target.value)} onKeyDown={(e) => e.key === "Enter" && other.trim() && answer(other.trim())} />
            <button className="btn" disabled={!other.trim()} onClick={() => answer(other.trim())}>
              回复
            </button>
          </div>
        </div>
      )}
      {organize && (
        <div className="approval">
          <div className="what">
            <b>要修改你的文件夹：{organize.reason}</b>
            <ul className="ops">
              {organize.ops.map((o, i) => (
                <li key={i}>{o}</li>
              ))}
            </ul>
            <div className="muted small">不会删除任何文件；被替换的文件先备份到「Tokenly 输出/备份」，完成后可一键撤销。</div>
          </div>
          <div className="row">
            <button className="btn" onClick={() => answerOrganize(true)}>
              同意执行
            </button>
            <button className="btn ghost" onClick={() => answerOrganize(false)}>
              不同意
            </button>
          </div>
        </div>
      )}
      {preview && (
        <div className="modal-back" onClick={() => setPreview(null)}>
          <div className="modal preview" onClick={(e) => e.stopPropagation()}>
            <div className="row">
              <h2 className="grow">{preview.file.name}</h2>
              <button className="btn ghost sm" onClick={() => call("office:open", preview.file.path)}>
                用 Office 打开
              </button>
              <button className="link" onClick={() => setPreview(null)}>
                关闭
              </button>
            </div>
            <iframe className="preview-frame" sandbox="" srcDoc={preview.html} title="预览" />
            {preview.pages > 0 && (
              <div className="row">
                <span className="muted small">修改第</span>
                <input className="input page" type="number" min={1} max={preview.pages} value={pageEdit.page} onChange={(e) => setPageEdit({ ...pageEdit, page: e.target.value })} />
                <span className="muted small">页（共 {preview.pages} 页）</span>
                <input className="input grow" placeholder="改成什么，例如：换成柱状图，只保留前 5 名" value={pageEdit.text} onChange={(e) => setPageEdit({ ...pageEdit, text: e.target.value })} />
                <button
                  className="btn"
                  disabled={running || !(Number(pageEdit.page) >= 1 && Number(pageEdit.page) <= preview.pages) || !pageEdit.text.trim()}
                  onClick={() => {
                    const t = `把「${preview.report}」的第 ${pageEdit.page} 页改成：${pageEdit.text.trim()}（用 update_report_page 只改这一页）`;
                    setPreview(null);
                    send(t);
                  }}
                >
                  修改
                </button>
              </div>
            )}
          </div>
        </div>
      )}
      {budgetAsk && (
        <div className="approval">
          <div className="what">
            <b>本任务已花费 {usd(budgetAsk.spent)}，已达到费用上限</b>
          </div>
          <div className="row">
            <button className="btn" onClick={() => (call("office:budget-answer", budgetAsk.reqId, true), setBudgetAsk(null))}>
              继续
            </button>
            <button className="btn ghost" onClick={() => (call("office:budget-answer", budgetAsk.reqId, false), setBudgetAsk(null))}>
              暂停
            </button>
          </div>
        </div>
      )}
      {error && <div className="error inline">{error}</div>}
      {pasted.length > 0 && (
        <div className="pasted muted small">
          📎 {pasted.join("、")}
          <button className="link" onClick={() => setPasted([])}>
            移除
          </button>
        </div>
      )}
      <footer
        className="composer"
        onDragOver={(e) => e.dataTransfer.types.includes("Files") && e.preventDefault()}
        onDrop={(e) => {
          const files = [...e.dataTransfer.files].filter((f) => f.type.startsWith("image/"));
          if (files.length) {
            e.preventDefault();
            addImages(files);
          }
        }}
      >
        <textarea
          onPaste={(e) => {
            const files = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
            if (files.length) {
              e.preventDefault();
              addImages(files);
            }
          }}
          value={text}
          placeholder={running ? "正在处理…" : "描述任务，例如：按区域汇总全年销售额，生成带图表的 Excel。可粘贴截图。Enter 发送，Shift+Enter 换行"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {running ? (
          <button className="btn danger" onClick={() => call("office:abort", s.id)}>
            停止
          </button>
        ) : (
          <>
            {text.trim().length > 8 && !saved.some((x) => x.text === text.trim()) && (
              <button
                className="btn ghost sm"
                title="存为常用任务，下次一键填入"
                onClick={() => {
                  const title = text.trim().replace(/\s+/g, " ").slice(0, 14);
                  keepSaved([...saved, { title, text: text.trim() }].slice(-12));
                }}
              >
                存为常用
              </button>
            )}
            <button className="btn" onClick={() => send()} disabled={!text.trim() && !pasted.length}>
              发送
            </button>
          </>
        )}
      </footer>
    </section>
  );
}
