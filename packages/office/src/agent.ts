/**
 * The office agent (docs/06 C, docs/07, docs/08, docs/18): the model works on the user's files with
 * run_python / ask_user / make_report in a PythonSandbox. Before the first message the system reads
 * every file and adds an overview with data-quality findings; numbers in the answer and in reports
 * are checked against what was actually computed (guard.ts). Measured by evals/office.
 * docs/18 adds: read_image (pictures and scanned PDFs, through a model that can see), web search,
 * update_report_page, remember, and — when the host offers them — export_pdf and organize_files.
 */
import { ApiError, canWebSearch, READ_PAGE_TOOL, readsPages, costUsd, runTurn, runWebCall, WEB_TOOL_NAMES, WEB_TOOLS, webCallLabel, ZERO_USAGE, addUsage, type Client, type ImagePart, type Item, type ModelInfo, type Usage, type WebService } from "@tokenly-studio/core";
import { evidenceFrom, numbersIn, specText, unbacked } from "./guard.ts";
import { officeSystemPrompt, officeTools } from "./prompt.ts";
import { FONT_PATH, HELPERS_DIR, type PythonSandbox } from "./sandbox.ts";

export type OfficeQuestion = { question: string; options?: string[] };
export type OfficeEvent =
  | { type: "text"; delta: string }
  | { type: "python"; code: string }
  | { type: "python_done"; output: string; error: boolean; files: string[] }
  | { type: "ask"; question: string; options?: string[] }
  | { type: "report"; output: string }
  | { type: "guard"; where: "answer" | "report"; numbers: string[] }
  /** The answer just given will be replaced by a revised one (after the recheck or a number check). */
  | { type: "revise"; reason: "recheck" | "guard" }
  | { type: "usage"; usd: number; total: Usage }
  /** A step that is not Python (看图, 搜索, 整理文件, PDF, 记住…, docs/18): `output` when it is done. */
  | { type: "action"; label: string; output?: string; error?: boolean };

/** One change to the user's folder (organize_files, docs/18). Paths relative to the folder, except `from` of save / replace (/work/out/…). */
export type FileOp = { op: "mkdir" | "move" | "copy" | "save" | "replace"; from?: string; to: string };

export type OfficeAgentOptions = {
  client: Client;
  model: ModelInfo;
  sandbox: PythonSandbox;
  /** Shows the question to the user (the desktop: a card with the options) and returns the answer. */
  ask: (q: OfficeQuestion) => Promise<string>;
  onEvent?: (e: OfficeEvent) => void;
  maxSteps?: number;
  today?: string;
  /** Read every file and add the overview to the first message (default on). */
  overview?: boolean;
  /** Check numbers in answers and reports (default on). */
  guard?: boolean;
  /** After the first answer, recompute the core numbers in a fresh Python environment (default on). */
  recheck?: boolean;
  /** A saved task to continue: its conversation so far (the file overview is already in it). */
  items?: Item[];
  /** Ask (onBudget) once the session has cost this much (USD); without onBudget, stop there. */
  budgetUsd?: number;
  onBudget?: (spentUsd: number) => Promise<boolean>;
  /** The model that reads pictures (read_image, docs/18); default the task's model. */
  vision?: { client: Client; model: ModelInfo };
  /** Web search (docs/18), on when given. `service` runs web_search / read_page for models without a built-in search. */
  web?: { service?: WebService };
  /** Changes the user's folder (organize_files); offered only when given. The host asks the user and backs up first. */
  organize?: (ops: FileOp[], reason: string) => Promise<string>;
  /** A PDF copy of a deliverable in /work/out (export_pdf); offered only when given. Returns what to tell the model. */
  exportPdf?: (file: string) => Promise<string>;
  /** The user's standing preferences, and how to add one (remember). */
  notes?: string;
  remember?: (fact: string) => void;
};

export class Stopped extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Stopped";
  }
}

/** How read_image asks the vision model to read. */
const LOOK_PROMPT =
  "You read pictures for an office assistant. For each picture, write out all of its text exactly as printed (numbers, dates, names, codes, units), in reading order; tables as Markdown tables. Never guess: write [看不清] for what cannot be read. Then, if a question is given, answer it from the pictures. Write in Chinese.";
const LOOK_BATCH = 3; // pictures per vision request

/** A report spec with one page replaced (page numbers as in PowerPoint: 1 cover, 2 summary when there is one, then the blocks). */
export function replacePage(spec: unknown, page: number, block: Record<string, unknown>): Record<string, unknown> | string {
  const s = JSON.parse(JSON.stringify(spec ?? {})) as Record<string, unknown>;
  const blocks = Array.isArray(s.blocks) ? (s.blocks as unknown[]) : [];
  const hasSummary = Array.isArray(s.summary) && (s.summary as unknown[]).length > 0;
  if (page === 1) {
    for (const k of ["title", "subtitle", "author", "date", "theme"]) if (block[k] !== undefined) s[k] = block[k];
    return s;
  }
  if (hasSummary && page === 2) {
    const pts = block.points ?? block.summary;
    if (!Array.isArray(pts)) return "第 2 页是「核心结论」：block 要写成 {\"points\": [...]}";
    s.summary = pts;
    return s;
  }
  const i = page - (hasSummary ? 3 : 2);
  if (!Number.isInteger(i) || i < 0 || i >= blocks.length) return `没有第 ${page} 页：这份汇报共 ${blocks.length + (hasSummary ? 2 : 1)} 页`;
  blocks[i] = block;
  s.blocks = blocks;
  return s;
}

/** How many numbers (other than years, days and list numbers) an answer states. */
const numbersInAnswer = (s: string) => numbersIn(s).filter((n) => !(Number.isInteger(Math.abs(n.value)) && !n.unit && (Math.abs(n.value) <= 31 || (Math.abs(n.value) >= 1990 && Math.abs(n.value) <= 2035)))).length;

const clip = (s: string, n = 6000) => (s.length > n ? s.slice(0, n / 2) + "\n…（输出太长，已截断）…\n" + s.slice(-n / 2 + 500) : s);
const safeName = (s: unknown) => String(s || "汇报").replace(/[\\/:*?"<>|]/g, "_");
const parseArgs = (raw: string): Record<string, unknown> | null => {
  try {
    const a = JSON.parse(raw || "{}");
    return a && typeof a === "object" ? a : {};
  } catch {
    return null;
  }
};
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export class OfficeAgent {
  items: Item[] = [];
  usage: Usage = ZERO_USAGE;
  usd = 0;
  steps = 0;
  python = 0;
  pythonErrors = 0;
  timeouts = 0;
  reports = 0;
  looks = 0;
  searches = 0;
  asked: string[] = [];
  guardLog: { where: string; numbers: string[]; after?: string[] }[] = [];
  /** What the 复核 step printed (empty when it did not run). */
  recheckOutput = "";
  /** Everything the model computed or was given: what the number guard checks against. */
  evidence: string[] = [];
  overviewText = "";
  /** make_report specs as sent (for checks and for reopening a report). */
  specs: unknown[] = [];
  /** The current spec of each report by name (make_report, then update_report_page): for previews and page edits. */
  reportSpecs = new Map<string, Record<string, unknown>>();
  private o: OfficeAgentOptions;
  private system: string;
  private started = false;
  private signal: AbortSignal | undefined;
  private askChecked = new Set<string>();
  /** read_image results by picture: each is sent to the vision model once per task. */
  private looked = new Map<string, string>();
  private limit: number;

  constructor(o: OfficeAgentOptions) {
    this.o = o;
    this.system = officeSystemPrompt({ today: o.today, web: !!o.web && canWebSearch(o.model), organize: !!o.organize, pdf: !!o.exportPdf, notes: o.notes });
    this.limit = o.budgetUsd ?? Infinity;
    if (o.items?.length) {
      // Continuing: what was said and computed before still counts as evidence for the number checks.
      this.items = [...o.items];
      this.started = true;
      const results = new Map<string, string>();
      for (const it of o.items) {
        if (it.type === "user" || it.type === "assistant") this.evidence.push(it.text);
        else if (it.type === "tool_result") {
          this.evidence.push(it.output);
          results.set(it.id, it.output);
        }
      }
      // The reports as they were last rendered, so pages can still be changed and previewed.
      for (const it of o.items) {
        if (it.type !== "tool_call" || !results.get(it.id)?.startsWith("已生成")) continue;
        const a = parseArgs(it.args);
        if (!a) continue;
        const spec = typeof a.spec === "string" ? parseArgs(a.spec) : a.spec;
        if (it.name === "make_report" && spec) this.reportSpecs.set(safeName(a.name), spec as Record<string, unknown>);
        if (it.name === "update_report_page") {
          const cur = this.reportSpecs.get(safeName(a.name));
          const next = cur && replacePage(cur, Number(a.page), (a.block ?? {}) as Record<string, unknown>);
          if (next && typeof next !== "string") this.reportSpecs.set(safeName(a.name), next);
        }
      }
    }
  }

  /** The spec behind a deliverable made by make_report ("汇报.pptx" → its spec), for the preview. */
  specFor(file: string) {
    return this.reportSpecs.get(file.replace(/^.*[\\/]/, "").replace(/\.(pptx|docx)$/i, ""));
  }

  /** Reads every file under /work/in and returns the overview the model will get. */
  async readFiles() {
    const r = await this.o.sandbox.run(`import tokenly_office\nprint(tokenly_office.overview())`, { fresh: true, timeoutMs: 120_000 });
    this.overviewText = (r.out || "").trim() || `（系统预读失败：${r.error}）`;
    this.evidence.push(this.overviewText);
    return this.overviewText;
  }

  /** One user message → the final answer (after the number check). Throws Stopped when aborted or over budget. */
  async send(text: string, signal?: AbortSignal): Promise<string> {
    this.signal = signal;
    let first = text;
    if (!this.started) {
      this.started = true;
      this.evidence.push(text);
      if (this.o.overview !== false) {
        if (!this.overviewText) await this.readFiles();
        first = `${text}\n\n---\n（以下是系统预读的文件概览）\n${this.overviewText}`;
      }
    } else this.evidence.push(text);
    let answer = await this.turn(first);
    // Independent recheck (docs/06 C8 #5): the core numbers once more, from the raw files, with new code.
    if (this.o.recheck !== false && !this.recheckOutput && numbersInAnswer(answer) >= 3) {
      this.recheckOutput = "(running)";
      this.o.onEvent?.({ type: "revise", reason: "recheck" });
      answer = await this.turn(
        "系统复核：请用 recheck_python（全新的 Python 环境，没有之前的变量）从 /work/in 的原始文件重新计算你回答里最关键的 3–5 个数字，换一种写法（不要复制之前的代码），打印「名称: 数值」。" +
          "如果和回答不一致，找出原因并改正；最后给出（改正后的）完整回答。",
      );
    }
    if (this.o.guard !== false) {
      const missing = unbacked(answer, evidenceFrom(this.evidence));
      if (missing.length) {
        this.o.onEvent?.({ type: "guard", where: "answer", numbers: missing });
        const entry: { where: string; numbers: string[]; after?: string[] } = { where: "answer", numbers: missing };
        this.guardLog.push(entry);
        this.o.onEvent?.({ type: "revise", reason: "guard" });
        answer = await this.turn(`系统核对：你的回答里这些数字在计算输出里找不到：${missing.slice(0, 15).join("、")}。请核对：是算出来的就用 run_python 打印出来确认，不对就改正，然后重新给出完整的回答。`);
        entry.after = unbacked(answer, evidenceFrom(this.evidence));
      }
    }
    return answer;
  }

  private spend(m: ModelInfo, u: Usage) {
    this.usage = addUsage(this.usage, u);
    this.usd += costUsd(m, u);
    this.o.onEvent?.({ type: "usage", usd: this.usd, total: this.usage });
  }

  private async turn(text: string): Promise<string> {
    this.items.push({ type: "user", text });
    let said = "";
    const m = this.o.model;
    // GPT and own providers with a built-in search search by themselves; the others call web_search / read_page here.
    const web = !!this.o.web && canWebSearch(m);
    const webTools = web && m.webMode === "tools" && !!this.o.web?.service;
    // Own providers with a built-in search also open pages with read_page (reader.ts).
    const readTool = web && !webTools && readsPages(m) && !!this.o.web?.service;
    const tools = [...officeTools({ organize: !!this.o.organize, pdf: !!this.o.exportPdf }), ...(webTools ? WEB_TOOLS : readTool ? [READ_PAGE_TOOL] : [])];
    for (let step = 0; step < (this.o.maxSteps ?? 30); step++) {
      if (this.signal?.aborted) throw new Stopped("已停止");
      if (this.usd >= this.limit) {
        const go = (await this.o.onBudget?.(this.usd)) ?? false;
        if (!go) throw new Stopped(`已达到费用上限 $${this.limit.toFixed(2)}，任务暂停`);
        this.limit = this.usd + (this.o.budgetUsd ?? 1);
      }
      const r = await runTurn(this.o.client, { model: m, system: this.system, items: this.items, tools, web: web && !webTools, maxOutput: 12000, signal: this.signal }, (e) => {
        if (e.type === "text") this.o.onEvent?.({ type: "text", delta: e.delta });
        else if (e.type === "searching") this.o.onEvent?.({ type: "action", label: "联网搜索" });
      });
      this.items.push(...r.items);
      this.steps++;
      if (r.searches) {
        this.searches += r.searches;
        this.usd += (r.searches * (m.webPrice ?? 14)) / 1000;
      }
      this.spend(m, r.usage);
      const calls = r.items.filter((i): i is Extract<Item, { type: "tool_call" }> => i.type === "tool_call");
      const s = r.items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text).join("");
      if (s) said = s;
      if (!calls.length) return said;
      for (const c of calls) this.items.push({ type: "tool_result", id: c.id, output: await this.tool(c.name, c.args) });
    }
    return said + "\n（步数用完）";
  }

  /** /work/in/<path> for a path as the overview shows it (or already absolute). */
  private inPath(p: unknown) {
    const s = String(p ?? "").trim().replace(/\\/g, "/");
    return s.startsWith("/work/") ? s : `/work/in/${s.replace(/^\/+/, "")}`;
  }

  /** read_image: pictures and scanned pages → text, through the vision model (docs/18). */
  private async readImage(args: Record<string, unknown>): Promise<string> {
    const box = this.o.sandbox;
    const file = this.inPath(args.path);
    const pages = Array.isArray(args.pages) ? args.pages.map(Number).filter((n) => Number.isInteger(n) && n > 0) : null;
    const label = `看图：${file.replace(/^\/work\/(in|out)\/[^/]+\//, "")}${pages ? `（第 ${pages.join("、")} 页）` : ""}`;
    this.o.onEvent?.({ type: "action", label });
    const done = (output: string, error = false) => {
      this.o.onEvent?.({ type: "action", label, output: clip(output, 3000), error });
      return output;
    };
    const r = await box.run(`import office_view\nprint(office_view.image_pages(${JSON.stringify(file)}, ${pages ? JSON.stringify(pages) : "None"}))`, { fresh: true, timeoutMs: 120_000 });
    let list: { file: string; label: string }[] | { error: string };
    try {
      list = JSON.parse((r.out || "").trim().split("\n").pop() || "{}");
    } catch {
      return done(`无法读取图片：${r.error ?? r.out}`, true);
    }
    if (!Array.isArray(list)) return done(list.error ?? "无法读取图片", true);
    // The same pictures again (another question, or the same pages asked differently): the text has everything.
    const key = `${file}|${list.map((x) => x.label).join("|")}`;
    const seen = this.looked.get(key);
    if (seen) {
      done("（已读过，用之前的识别结果）");
      return `（这些图片之前已识别过，下面是当时的完整转录，请直接从中找答案，不要再重复识别）\n${seen}`;
    }
    const files = await box.files("/tmp/look");
    const vision = this.o.vision ?? { client: this.o.client, model: this.o.model };
    const question = String(args.question ?? "").trim();
    const parts: string[] = [];
    for (let i = 0; i < list.length; i += LOOK_BATCH) {
      const batch = list.slice(i, i + LOOK_BATCH);
      const images: ImagePart[] = batch.map((x) => ({ mime: "image/jpeg", data: b64(files[x.file] ?? new Uint8Array()) }));
      const names = batch.map((x, k) => `图 ${k + 1}：${x.label}`).join("\n");
      try {
        const v = await runTurn(
          vision.client,
          { model: vision.model, system: LOOK_PROMPT, items: [{ type: "user", text: `${names}\n${question ? `问题：${question}` : "请逐张转写。"}`, images }], maxOutput: 6000, signal: this.signal },
          () => {},
        );
        this.spend(vision.model, v.usage);
        this.looks += batch.length;
        parts.push(`【${batch.map((x) => x.label).join("、")}】\n${v.items.filter((x) => x.type === "assistant").map((x) => (x as { text: string }).text).join("\n")}`);
      } catch (e) {
        if (this.signal?.aborted) throw new Stopped("已停止");
        const msg = e instanceof ApiError ? e.message : (e as Error).message;
        return done(`看图失败（${vision.model.name}）：${msg}。这个模型可能不能看图：请告诉用户在「高级设置 → 看图模型」里选一个能看图的模型。`, true);
      }
    }
    const text = parts.join("\n\n");
    this.evidence.push(text);
    this.looked.set(key, text);
    return done(text);
  }

  private async tool(name: string, rawArgs: string): Promise<string> {
    const args = parseArgs(rawArgs);
    if (!args) return "参数不是合法的 JSON，请重试";
    const box = this.o.sandbox;
    if (name === "run_python") {
      const code = String(args.code ?? "");
      this.python++;
      this.o.onEvent?.({ type: "python", code });
      const r = await box.run(code);
      if (r.error) this.pythonErrors++;
      if (r.timedOut) this.timeouts++;
      this.evidence.push(r.out, r.error ?? "");
      const files = Object.keys(await box.files("/work/out")).map((p) => p.replace("/work/out/", ""));
      const output = clip(`${r.out}${r.error ? `\n${r.error}` : ""}`.trim() || "(没有输出)");
      this.o.onEvent?.({ type: "python_done", output, error: !!r.error, files });
      return `${output}\n[/work/out: ${files.join(", ") || "空"}]`;
    }
    if (name === "recheck_python") {
      const code = String(args.code ?? "");
      this.o.onEvent?.({ type: "python", code });
      const r = await box.run(code, { fresh: true });
      this.evidence.push(r.out, r.error ?? "");
      const output = clip(`${r.out}${r.error ? `\n${r.error}` : ""}`.trim() || "(没有输出)");
      this.recheckOutput = (this.recheckOutput === "(running)" ? "" : this.recheckOutput + "\n") + output;
      this.o.onEvent?.({ type: "python_done", output, error: !!r.error, files: [] });
      return output;
    }
    if (name === "ask_user") {
      const q = { question: String(args.question ?? ""), options: Array.isArray(args.options) ? args.options.map(String) : undefined };
      // The user decides on these numbers: they must be right too (checked once per question).
      if (this.o.guard !== false) {
        const missing = unbacked(`${q.question}\n${(q.options ?? []).join("\n")}`, evidenceFrom(this.evidence));
        if (missing.length && !this.askChecked.has(q.question)) {
          this.askChecked.add(q.question);
          this.guardLog.push({ where: "ask", numbers: missing });
          return `系统核对：问题里这些数字在你的计算输出里找不到：${missing.slice(0, 10).join("、")}。请先用 run_python 算出并打印核对，再提问（问题还没有发给用户）。`;
        }
      }
      this.asked.push(`${q.question}${q.options ? ` [${q.options.join(" / ")}]` : ""}`);
      this.o.onEvent?.({ type: "ask", ...q });
      const reply = await this.o.ask(q);
      this.evidence.push(reply);
      return `用户回答：${reply}`;
    }
    if (name === "make_report") {
      this.reports++;
      let spec = args.spec;
      if (typeof spec === "string") {
        spec = parseArgs(spec);
        if (!spec) return "spec 不是合法的 JSON，请传对象";
      }
      this.specs.push(spec);
      if (this.o.guard !== false && this.reports <= 2) {
        const missing = unbacked(specText(spec), evidenceFrom(this.evidence));
        if (missing.length) {
          this.o.onEvent?.({ type: "guard", where: "report", numbers: missing });
          this.guardLog.push({ where: "report", numbers: missing });
          return `系统核对：内容里这些数字在你的计算输出里找不到：${missing.slice(0, 15).join("、")}。请先用 run_python 算出并打印核对，改正后再调用 make_report。`;
        }
      }
      return this.render(safeName(args.name), (spec ?? {}) as Record<string, unknown>);
    }
    if (name === "update_report_page") {
      const nm = safeName(args.name);
      const cur = this.reportSpecs.get(nm);
      if (!cur) return `没有名为「${nm}」的汇报：先用 make_report 生成${this.reportSpecs.size ? `（已有：${[...this.reportSpecs.keys()].join("、")}）` : ""}`;
      let block = args.block;
      if (typeof block === "string") block = parseArgs(block);
      if (!block || typeof block !== "object") return "block 要写成对象，格式和 make_report 里的一样";
      const next = replacePage(cur, Number(args.page), block as Record<string, unknown>);
      if (typeof next === "string") return next;
      if (this.o.guard !== false) {
        const missing = unbacked(specText({ blocks: [block] }), evidenceFrom(this.evidence));
        if (missing.length) {
          this.o.onEvent?.({ type: "guard", where: "report", numbers: missing });
          this.guardLog.push({ where: "report", numbers: missing });
          return `系统核对：这一页里这些数字在你的计算输出里找不到：${missing.slice(0, 15).join("、")}。请先用 run_python 算出并打印核对，再修改。`;
        }
      }
      return this.render(nm, next, `改了第 ${Number(args.page)} 页`);
    }
    if (name === "read_image") return this.readImage(args);
    if (WEB_TOOL_NAMES.has(name) && this.o.web?.service) {
      const label = webCallLabel(name, rawArgs) ?? name;
      this.o.onEvent?.({ type: "action", label: name === "web_search" ? `搜索：${label}` : label });
      const r = await runWebCall(this.o.web.service, name, rawArgs);
      if (r.counted) {
        this.searches++;
        this.usd += (this.o.model.webPrice ?? 1) / 1000;
      }
      this.evidence.push(r.output);
      this.o.onEvent?.({ type: "action", label: name === "web_search" ? `搜索：${label}` : label, output: clip(r.output, 3000), error: /^(搜索|读取)失败|^参数不完整/.test(r.output) });
      return r.output;
    }
    if (name === "remember") {
      const fact = String(args.fact ?? "").trim().slice(0, 300);
      if (!fact) return "fact 不能为空";
      this.o.remember?.(fact);
      this.o.onEvent?.({ type: "action", label: `记住：${fact}`, output: "" });
      return this.o.remember ? "已记住，以后的任务都会用到" : "这里不能保存偏好";
    }
    if (name === "export_pdf" && this.o.exportPdf) {
      const file = String(args.file ?? "").replace(/^\/work\/out\//, "");
      const label = `导出 PDF：${file}`;
      this.o.onEvent?.({ type: "action", label });
      const out = await this.o.exportPdf(file).catch((e) => `导出失败：${(e as Error).message}`);
      this.o.onEvent?.({ type: "action", label, output: out, error: out.startsWith("导出失败") });
      return out;
    }
    if (name === "organize_files" && this.o.organize) {
      const ops = (Array.isArray(args.ops) ? args.ops : []).map((x: Record<string, unknown>) => ({ op: String(x?.op) as FileOp["op"], from: x?.from === undefined ? undefined : String(x.from), to: String(x?.to ?? "") }));
      if (!ops.length) return "ops 不能为空";
      const reason = String(args.reason ?? "");
      const label = `整理文件：${reason || `${ops.length} 项操作`}`;
      this.o.onEvent?.({ type: "action", label });
      const out = await this.o.organize(ops, reason).catch((e) => `没有执行：${(e as Error).message}`);
      this.evidence.push(out);
      this.o.onEvent?.({ type: "action", label, output: out, error: /^没有执行|失败/.test(out) });
      return out;
    }
    return `未知工具 ${name}`;
  }

  /** make_report / update_report_page: both files from one spec. */
  private async render(nm: string, spec: Record<string, unknown>, note = "") {
    const box = this.o.sandbox;
    await box.write(`${HELPERS_DIR}/spec.json`, new TextEncoder().encode(JSON.stringify(spec ?? {})));
    const pptx = JSON.stringify(`/work/out/${nm}.pptx`);
    const docx = JSON.stringify(`/work/out/${nm}.docx`);
    const r = await box.run(
      [
        "import json, os, office_render as R",
        `spec = json.load(open(${JSON.stringify(`${HELPERS_DIR}/spec.json`)}, encoding="utf8"))`,
        "problems = R.validate(spec)",
        "if problems:",
        '    print("请修改后再调用：" + chr(10) + "- " + (chr(10) + "- ").join(problems))',
        "else:",
        `    R.render_pptx(spec, ${pptx})`,
        `    R.render_docx(spec, ${docx}, font_path=${JSON.stringify(FONT_PATH)} if os.path.exists(${JSON.stringify(FONT_PATH)}) else None)`,
        "    from pptx import Presentation",
        `    print("已生成 ${nm}.pptx（" + str(len(Presentation(${pptx}).slides)) + " 页）和 ${nm}.docx")`,
      ].join("\n"),
      { fresh: true },
    );
    let output = clip(`${r.out}${r.error ? `
生成失败：${r.error}` : ""}`.trim());
    // Results starting with 已生成 are how a reopened task finds its reports (constructor).
    if (output.startsWith("已生成")) {
      this.reportSpecs.set(nm, spec);
      if (note) output += `（${note}）`;
    }
    this.o.onEvent?.({ type: "report", output });
    return output;
  }
}
