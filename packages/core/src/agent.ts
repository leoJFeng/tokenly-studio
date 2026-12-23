/**
 * The coding agent loop (docs/02 §4): send the conversation, run the tool calls the model asks for
 * (with approval), feed results back, repeat until the model answers without tools.
 */
import { ApiError, isNetworkError, networkDetail, runTurn, type Client, type Item, type StreamEvent, type ToolSpec } from "./api.ts";
import { Checkpoints } from "./checkpoint.ts";
import { agentSystemPrompt, badSummary, COMPACT_PROMPT, compactRequest, cutIndex, itemsChars, plainSummary } from "./context.ts";
import { addUsage, COMPACT_MODEL, costUsd, modelInfo, ZERO_USAGE, type ModelInfo, type Usage } from "./models.ts";
import { asksToShip, decide, toolchainDirs, type Mode, type Risk, type RiskInfo } from "./policy.ts";
import { pruneSnapshots, Snapshots } from "./snapshot.ts";
import { pushedRefs, remoteNames, remoteRefs, type ExternalOp } from "./external.ts";
import fs from "node:fs";
import path from "node:path";
import { ASPECTS, extOf, type Aspect, type ImageInput, type ImageResult } from "./media.ts";
import { resolvePath, TOOLS, type PlanStep, type ToolContext } from "./tools.ts";
import { canWebSearch, READ_PAGE_TOOL, runWebCall, WEB_TOOL_NAMES, WEB_TOOLS, webCallLabel, webService, type WebService } from "./web.ts";
import { readsPages } from "./reader.ts";

/**
 * `folders`: outside-the-workspace folders this asks about; 「本次都允许」 then allows them for the session.
 * `canAlways`: 「本次都允许」 is offered (folders, deletes and global installs; never push, deploy or system changes).
 */
export type ApprovalRequest = { tool: string; description: string; reason?: string; command?: string; folders?: string[]; canAlways?: boolean };
export type Approval = "yes" | "always" | "no";
export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "searching" }
  | { type: "tool_start"; id: string; tool: string; description: string }
  | { type: "tool_output"; id: string; chunk: string }
  | { type: "tool_end"; id: string; tool: string; output: string; diff?: string; denied?: boolean; error?: boolean; files?: string[] }
  | { type: "plan"; steps: PlanStep[] }
  /** A command reached beyond this computer (docs/20): listed under 对外操作. */
  | { type: "external"; op: ExternalOp }
  | { type: "usage"; turn: Usage; total: Usage; costUsd: number; searches: number }
  | { type: "compacted"; before: number; after: number }
  | { type: "items"; items: Item[] }
  /** A message the user typed while the agent was working, now handed to the model. */
  | { type: "user_added"; text: string }
  /** The connection to the model broke (docs/16 §5): this step is being tried again; drop its half-shown text. */
  | { type: "retry"; attempt: number; of: number; waitSec: number; error: string }
  | { type: "done"; text: string; stopped?: Stop };
/** Why a task paused: the user's cost limit, the optional step limit, the same action repeated, or Stop. */
export type Stop = "budget" | "steps" | "repeat" | "aborted" | "length";
/** A step that stopped at the output limit with no tool call (long thinking): nudge and retry this many times. */
export const CUT_RETRIES = 2;
export const CUT_NUDGE = "（Studio 自动提示）上一步的输出达到长度上限被截断了，没有执行任何操作。请少写思考过程，直接调用工具做下一步；文件内容很长时分几次写。";
/** The same tool call (name + arguments) this many times in a row means the model is stuck. */
export const REPEAT_LIMIT = 6;
/**
 * Compact before a request passes this many tokens even when the model's window is larger (docs/16 §6), as Claude Code
 * does: every step resends the whole history, and one cache miss on a huge one costs as much as dozens of steps.
 */
export const COMPACT_AT = 200_000;
/** Characters of the current request kept word for word through a compaction (docs/30). */
export const CURRENT_ASK_MAX = 8_000;
/** Waits (seconds) before trying a step again after the connection broke; one try per entry (docs/16 §5). */
export const NET_RETRY_WAITS = [2, 5, 10];

/**
 * Pictures for the coding agent (docs/13): the model the user picked under 「生图模型」 on Tokenly or
 * their own provider. Absent = no generate_image tool (the model draws with code instead).
 */
export type AgentImage = {
  /** "GPT Image 2.5 Sunburst（Tokenly）": shown in the tool line and told to the model. */
  label: string;
  /** Rough price of one picture in USD, for the question after the free ones; undefined = billed by the provider. */
  priceUsd?: number;
  generate(input: ImageInput, signal?: AbortSignal): Promise<ImageResult>;
};
/** Pictures per message that 「询问」 makes without asking (docs/20); 「自动」 and 「全权」 have no count limit, only the budget. */
export const FREE_IMAGES = 20;
export const freeImages = (mode: Mode) => (mode === "ask" ? FREE_IMAGES : mode === "read-only" ? 0 : Infinity);

export type AgentOptions = {
  /** Tokenly's API (or a single provider in tests). */
  client: Client;
  /** The client for a given model when models come from several providers (docs/11); default `client`. */
  clientFor?: (m: ModelInfo) => Client;
  model: string;
  root: string;
  mode: Mode;
  /** Web search (on by default in the apps); can be switched during a session with setWeb. */
  web?: boolean;
  catalog?: ModelInfo[];
  /** The web search service for models without a built-in search; replaceable in tests. */
  webService?: WebService;
  /** The search service per model (own-key models search on Tokenly or Tavily, docs/11); default `webService`. */
  webFor?: (m: ModelInfo) => WebService | undefined;
  /** Pause and ask once the session has cost this much (USD). Unset = no limit (the default since 0.5.0). */
  budgetUsd?: number;
  /** Waits (seconds) before each retry after a broken connection; default NET_RETRY_WAITS. Tests use zeros. */
  netRetryWaits?: number[];
  /** Sent with every request as the cache key (docs/16 §6): the session id. */
  cacheKey?: string;
  /** Optional cap on model calls per message. Unset = none: a stuck loop is caught by REPEAT_LIMIT instead. */
  maxSteps?: number;
  approve: (r: ApprovalRequest) => Promise<Approval>;
  /** Asked when the budget is reached: true = continue with another budget's worth. */
  onBudget?: (spentUsd: number) => Promise<boolean>;
  onEvent: (e: AgentEvent) => void;
  items?: Item[];
  image?: AgentImage;
  /** Where commands' workspace snapshots are kept (docs/20), e.g. ~/.tokenly/snapshots/<session>. Unset = commands are not undoable. */
  snapshotDir?: string;
  /** 对外操作 of earlier runs of this session. */
  external?: ExternalOp[];
};

export class Agent {
  items: Item[];
  usage: Usage = ZERO_USAGE;
  cost = 0;
  searches = 0;
  readonly checkpoints = new Checkpoints();
  private allowed = new Set<Risk>(); // risks approved for the rest of the session (deletes, global installs in 「询问」)
  private allowedDirs = new Set<string>(); // outside-the-workspace folders approved for the rest of the session
  private lastInput = 0;
  private limit: number;
  private pending: string[] = []; // typed by the user while a task runs (inject)
  private imagesThisTurn = 0;
  /** This turn (docs/20): the user asked to push / deploy; web content was read; sending out was confirmed since. */
  private intent = false;
  private webRead = false;
  private webOk = false;
  /** 对外操作 (docs/20). */
  readonly external: ExternalOp[];
  /** The date in the system prompt: the day the agent started, so a session that runs past midnight keeps its cache. */
  private readonly started = new Date();
  private sys?: { key: string; text: string };

  private o: AgentOptions;
  constructor(o: AgentOptions) {
    this.o = o;
    this.items = o.items ? [...o.items] : [];
    this.limit = o.budgetUsd ?? Infinity;
    this.external = o.external ? [...o.external] : [];
    if (o.snapshotDir) {
      pruneSnapshots(path.dirname(o.snapshotDir));
      this.checkpoints.snapshots = new Snapshots(o.root, o.snapshotDir);
    }
  }

  /**
   * A message typed while a task is running: handed to the model before its next step, so the user
   * can steer without stopping. Returns false when no task is running (send it normally instead).
   */
  inject(text: string): boolean {
    if (!this.busy) return false;
    this.pending.push(text);
    return true;
  }
  private busy = false;
  private takePending() {
    if (!this.pending.length) return false;
    for (const text of this.pending.splice(0)) {
      if (asksToShip(text)) this.intent = true;
      this.items.push({ type: "user", text });
      this.o.onEvent({ type: "user_added", text });
    }
    return true;
  }

  get model() {
    return modelInfo(this.o.model, this.o.catalog);
  }
  /** Where a model's requests go. On Tokenly the client does its own web search (or none): the platform must not add it (FTokenly docs/26). */
  private client(m: ModelInfo): Client {
    const c = this.o.clientFor?.(m) ?? this.o.client;
    return m.provider ? c : { ...c, headers: { ...c.headers, "X-Tokenly-Web": "client" } };
  }
  setModel(id: string) {
    this.o.model = id;
  }
  get mode() {
    return this.o.mode;
  }
  get web() {
    return !!this.o.web;
  }
  setWeb(on: boolean) {
    this.o.web = on;
  }
  /** The picture model (undefined = none), changeable during a session. */
  setImage(image: AgentImage | undefined) {
    this.o.image = image;
  }
  get image() {
    return this.o.image;
  }
  setMode(m: Mode) {
    this.o.mode = m;
    this.allowed.clear();
  }

  /**
   * Built once and kept while the settings it describes stay the same (docs/16 §6): the prompt is the start of every
   * request, and any change to it (a new date, edited notes) makes the provider's cache miss the whole history.
   */
  private systemPrompt(web: boolean, webTools: boolean, image: string | null) {
    const key = JSON.stringify([this.o.mode, web, webTools, image]);
    if (this.sys?.key !== key) this.sys = { key, text: agentSystemPrompt({ root: this.o.root, mode: this.o.mode, web, webTools, image, now: this.started }) };
    return this.sys.text;
  }

  private emitUsage(u: Usage, searches: number, m: ModelInfo) {
    this.usage = addUsage(this.usage, u);
    this.cost += costUsd(m, u) + (searches * (m.webPrice ?? 14)) / 1000;
    this.searches += searches;
    this.o.onEvent({ type: "usage", turn: u, total: this.usage, costUsd: this.cost, searches: this.searches });
  }

  /** Summarises older items when the next request would use > 70% of the model's window (or when forced). */
  async compact(force = false, signal?: AbortSignal) {
    const m = this.model;
    const next = this.lastInput + Math.ceil(itemsChars(this.items.slice(-4)) / 3);
    if (!force && next < Math.min(m.context * 0.7, COMPACT_AT)) return false;
    const cut = cutIndex(this.items);
    if (cut < 2) return false;
    const old = this.items.slice(0, cut);
    // Own providers summarise with the same model: Tokenly's cheap one may not be available to them.
    const cm = m.provider ? m : modelInfo(COMPACT_MODEL, this.o.catalog);
    // Some models carry on with the task instead (DeepSeek wrote its next tool call as text, 2026-12-08): check, retry once, else summarise by rule.
    let summary = "";
    for (const strict of [false, true]) {
      const r = await runTurn(this.client(cm), { model: cm, system: COMPACT_PROMPT, items: [{ type: "user", text: compactRequest(old, strict) }], maxOutput: 3000, signal }, () => {});
      this.emitUsage(r.usage, 0, cm);
      summary = r.items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text).join("\n");
      if (!badSummary(summary)) break;
      if (signal?.aborted) return false;
    }
    if (badSummary(summary)) summary = plainSummary(old);
    // The request being worked on stays word for word (docs/30): a summary of it loses details the model needs.
    const ask = [...old].reverse().find((i): i is Extract<Item, { type: "user" }> => i.type === "user");
    if (ask && !this.items.slice(cut).some((i) => i.type === "user")) summary += `\n\n用户当前的要求（原文）：\n${ask.text.length > CURRENT_ASK_MAX ? ask.text.slice(0, CURRENT_ASK_MAX) + "…" : ask.text}`;
    const before = this.items.length;
    this.items = [{ type: "summary", text: summary }, ...this.items.slice(cut)];
    this.lastInput = 0;
    this.o.onEvent({ type: "compacted", before, after: this.items.length });
    this.o.onEvent({ type: "items", items: this.items });
    return true;
  }

  async send(text: string, signal?: AbortSignal): Promise<string> {
    this.items.push({ type: "user", text });
    this.imagesThisTurn = 0;
    this.intent = asksToShip(text);
    this.webRead = false;
    this.webOk = false;
    this.busy = true;
    try {
      return await this.loop(signal);
    } finally {
      // Also when a request fails: later messages then go through send, not a queue nobody reads.
      if (this.busy) {
        this.busy = false;
        for (const t of this.pending.splice(0)) this.items.push({ type: "user", text: t });
      }
    }
  }

  private async loop(signal?: AbortSignal): Promise<string> {
    const ctx: ToolContext = { root: this.o.root, checkpoints: this.checkpoints, signal };
    let final = "";
    const maxSteps = this.o.maxSteps ?? Infinity;
    let lastCall = "", same = 0, cut = 0;
    for (let step = 0; ; step++) {
      if (signal?.aborted) return this.finish(final, "aborted");
      if (step >= maxSteps) return this.finish(final, "steps");
      if (same >= REPEAT_LIMIT) return this.finish(final, "repeat");
      if (this.cost >= this.limit) {
        const go = (await this.o.onBudget?.(this.cost)) ?? false;
        if (!go) return this.finish(final, "budget");
        this.limit = this.cost + (this.o.budgetUsd ?? Infinity);
      }
      this.takePending();
      await this.compact(false, signal);
      const m = this.model;
      const tools = this.o.mode === "read-only" ? Object.values(TOOLS).filter((t) => t.kind !== "write" && t.kind !== "command") : Object.values(TOOLS);
      const image = this.o.mode !== "read-only" && this.o.image ? this.o.image : undefined;
      // GPT searches with its own tool; the others call web_search / read_page, run here (docs/06 A).
      const web = !!this.o.web && canWebSearch(m);
      const webTools = web && m.webMode === "tools";
      // Own providers with a built-in search also open pages with read_page (reader.ts), when the host gives a reader.
      const readTool = web && !webTools && readsPages(m) && !!this.o.webFor?.(m);
      let r;
      // A step's items are kept only once its answer is complete, so a broken connection can just run it again.
      for (let attempt = 0; ; attempt++) {
        try {
          r = await runTurn(
            this.client(m),
            {
              model: m,
              system: this.systemPrompt(web, webTools, image?.label ?? null),
              items: this.items,
              tools: [...tools.map((t) => t.spec), ...(webTools ? WEB_TOOLS : readTool ? [READ_PAGE_TOOL] : []), ...(image ? [IMAGE_TOOL] : [])],
              web: web && !webTools,
              cacheKey: this.o.cacheKey,
              signal,
            },
            (e: StreamEvent) => {
              if (e.type === "text") this.o.onEvent({ type: "text", delta: e.delta });
              else if (e.type === "searching") this.o.onEvent({ type: "searching" });
            },
          );
          break;
        } catch (e) {
          if (signal?.aborted) return this.finish(final, "aborted");
          if (!isNetworkError(e)) throw e;
          const who = this.client(m).provider ?? "Tokenly";
          const waits = this.o.netRetryWaits ?? NET_RETRY_WAITS;
          if (attempt >= waits.length) throw new Error(`连接${who}失败，已重试 ${waits.length} 次（${networkDetail(e)}）。检查网络后发「继续」可以接着做。`);
          const waitSec = waits[attempt];
          this.o.onEvent({ type: "retry", attempt: attempt + 1, of: waits.length, waitSec, error: networkDetail(e) });
          await untilAborted(new Promise((res) => setTimeout(res, waitSec * 1000)), signal);
          if (signal?.aborted) return this.finish(final, "aborted");
        }
      }
      this.lastInput = r.usage.input;
      if (r.searches) this.webRead = true;
      this.items.push(...r.items);
      this.emitUsage(r.usage, r.searches, m);
      const calls = r.items.filter((i): i is Extract<Item, { type: "tool_call" }> => i.type === "tool_call");
      const said = r.items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text).join("");
      if (said) final = said;
      // Cut off at the output limit before calling a tool (e.g. 16k tokens of thinking): without this the task just ended silently.
      if (!calls.length && r.truncated && !this.pending.length) {
        if (++cut > CUT_RETRIES) return this.finish(final, "length");
        this.items.push({ type: "user", text: CUT_NUDGE });
        this.o.onEvent({ type: "items", items: this.items });
        continue;
      }
      if (calls.length) cut = 0;
      if (!calls.length) {
        this.o.onEvent({ type: "items", items: this.items });
        if (this.pending.length) continue; // the user wrote while it was answering: keep going
        return this.finish(final);
      }
      const sig = JSON.stringify(calls.map((c) => [c.name, c.args]));
      same = sig === lastCall ? same + 1 : 1;
      lastCall = sig;
      for (const c of calls) {
        const running =
          (webTools && WEB_TOOL_NAMES.has(c.name)) || (readTool && c.name === "read_page") ? this.runWeb(c, m) : c.name === IMAGE_TOOL.name && image ? this.runImage(c, ctx, image) : this.runTool(c, ctx);
        // Stop must work even when a tool never returns (a command whose pipes stay open, a hung request,
        // an approval nobody answers): stop waiting for it; its process was told to end through the signal.
        const output = await untilAborted(running, signal);
        if (output === null) {
          this.o.onEvent({ type: "tool_end", id: c.id, tool: c.name, output: "（已停止）", error: true });
          return this.finish(final, "aborted");
        }
        this.items.push({ type: "tool_result", id: c.id, output });
      }
      this.o.onEvent({ type: "items", items: this.items });
    }
  }

  private finish(text: string, stopped?: Stop) {
    this.busy = false;
    // A tool call without a result would make the next request invalid.
    const answered = new Set(this.items.filter((i) => i.type === "tool_result").map((i) => (i as { id: string }).id));
    for (const i of [...this.items]) if (i.type === "tool_call" && !answered.has(i.id)) this.items.push({ type: "tool_result", id: i.id, output: "（已中止）" });
    // Messages typed after the last step stay in the conversation for the next task (after the results).
    for (const t of this.pending.splice(0)) this.items.push({ type: "user", text: t });
    this.o.onEvent({ type: "done", text, stopped });
    return text;
  }

  /** web_search / read_page for models without a built-in search: shown like other tools, billed per call. */
  private async runWeb(c: { id: string; name: string; args: string }, m: ModelInfo): Promise<string> {
    const label = webCallLabel(c.name, c.args);
    const description = c.name === "web_search" ? `搜索：${label ?? ""}` : `读取：${(label ?? "").replace(/^读取 /, "")}`;
    this.o.onEvent({ type: "tool_start", id: c.id, tool: c.name, description });
    this.webRead = true;
    const r = await runWebCall(this.o.webFor?.(m) ?? this.o.webService ?? webService(this.o.client), c.name, c.args);
    if (r.counted) this.emitUsage(ZERO_USAGE, 1, m);
    this.o.onEvent({ type: "tool_end", id: c.id, tool: c.name, output: r.output, error: /^(搜索|读取)失败|^参数不完整/.test(r.output) });
    return r.output;
  }

  /**
   * generate_image: makes a picture and saves it in the workspace (undoable like an edit). 「询问」 makes FREE_IMAGES a
   * message, then asks with the price; 「自动」 and 「全权」 do not count (docs/20).
   */
  private async runImage(c: { id: string; name: string; args: string }, ctx: ToolContext, image: AgentImage): Promise<string> {
    const end = (output: string, extra: Partial<Extract<AgentEvent, { type: "tool_end" }>> = {}) => {
      this.o.onEvent({ type: "tool_end", id: c.id, tool: c.name, output, ...extra });
      return output;
    };
    let args: { prompt?: unknown; path?: unknown; aspect?: unknown; reference?: unknown };
    try {
      args = JSON.parse(c.args || "{}");
    } catch {
      return end("参数不是合法的 JSON，请重试", { error: true });
    }
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    const rel = typeof args.path === "string" ? args.path.trim() : "";
    const description = `生成图片 ${rel || "（缺少路径）"}`;
    this.o.onEvent({ type: "tool_start", id: c.id, tool: c.name, description });
    if (!prompt || !rel) return end("参数不完整：需要 prompt 和 path", { error: true });
    const aspect: Aspect = ASPECTS.includes(args.aspect as Aspect) ? (args.aspect as Aspect) : "1:1";
    let abs: string;
    let ref: { data: Buffer; mime: string } | undefined;
    try {
      const where = { root: this.o.root, full: this.o.mode === "full" };
      abs = resolvePath(where, rel);
      if (typeof args.reference === "string" && args.reference.trim()) {
        const r = resolvePath(where, args.reference);
        const ext = path.extname(r).toLowerCase();
        const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : ext === ".webp" ? "image/webp" : "";
        if (!mime) return end("参考图只能是 png、jpg 或 webp", { error: true });
        ref = { data: fs.readFileSync(r), mime };
      }
    } catch (e) {
      return end(`出错：${(e as Error).message}`, { error: true });
    }
    if (this.imagesThisTurn >= freeImages(this.o.mode)) {
      const reason = `这条消息已经生成了 ${this.imagesThisTurn} 张图${image.priceUsd !== undefined ? `，每张约 $${image.priceUsd.toFixed(2)}（扣 Tokenly 余额）` : "，费用计入你的服务商账户"}`;
      const a = await this.o.approve({ tool: c.name, description: `${description}（${image.label}）`, reason });
      if (a === "no") return end("用户拒绝了生成这张图。请改用代码绘制（Canvas / SVG / CSS），或询问用户。", { denied: true });
    }
    this.imagesThisTurn++;
    try {
      const r = await image.generate({ prompt, aspect, n: 1, ...(ref ? { refs: [ref] } : {}) }, ctx.signal);
      const f = r.files[0];
      // The real type decides the extension when the path has none.
      if (!path.extname(abs)) abs += "." + extOf(f.mime);
      this.checkpoints.record(description, [abs]);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, f.data);
      if (r.costUsd) {
        this.cost += r.costUsd;
        this.o.onEvent({ type: "usage", turn: ZERO_USAGE, total: this.usage, costUsd: this.cost, searches: this.searches });
      }
      const rel2 = path.relative(this.o.root, abs);
      const where = (rel2.startsWith("..") || path.isAbsolute(rel2) ? abs : rel2).split(path.sep).join("/");
      const ext = path.extname(abs).slice(1).toLowerCase().replace("jpeg", "jpg");
      const extWarn = ext !== extOf(f.mime) ? `（注意：文件实际是 ${f.mime} 格式）` : "";
      return end(`已保存 ${where}${extWarn}，${Math.round(f.data.length / 1024)} KB，画幅 ${aspect}，由 ${image.label} 生成${r.costUsd ? `，费用 $${r.costUsd.toFixed(3)}` : ""}。`, { files: [abs] });
    } catch (e) {
      return end(`生成失败：${(e as Error).message}`, { error: true });
    }
  }

  private async runTool(c: { id: string; name: string; args: string }, ctx: ToolContext): Promise<string> {
    const tool = TOOLS[c.name];
    const end = (output: string, extra: Partial<Extract<AgentEvent, { type: "tool_end" }>> = {}) => {
      this.o.onEvent({ type: "tool_end", id: c.id, tool: c.name, output, ...extra });
      return output;
    };
    if (!tool) return end(`未知工具：${c.name}`, { error: true });
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(c.args || "{}");
    } catch {
      return end("参数不是合法的 JSON，请重试", { error: true });
    }
    const description = tool.describe(args);
    this.o.onEvent({ type: "tool_start", id: c.id, tool: c.name, description });
    const mode = this.o.mode;
    let risk: RiskInfo | null = null;
    try {
      risk = tool.risk?.(args, ctx) ?? null;
    } catch {}
    let folders: string[] = [];
    try {
      if (mode !== "full") folders = tool.outside?.(args, ctx, this.allowedDirs) ?? [];
    } catch {}
    const r = risk?.risk;
    const webRead = r === "external" && this.webRead && !this.webOk;
    let d = decide(mode, tool.kind, { risk: r, outside: folders.length > 0, mutatesOutside: !!tool.mutates?.(args), intent: this.intent, webRead });
    // 「本次都允许」 given earlier for deletes / global installs (folders still ask in 「询问」 until allowed too).
    if (d === "ask" && (r === "local" || r === "global") && this.allowed.has(r) && !folders.length) d = "allow";
    if (d === "deny")
      return end(r === "floor" ? `Studio 不会执行这个操作（${risk!.reason}），任何权限下都一样。请换一种做法，或者让用户自己操作。` : `当前是只读模式，不能执行：${description}`, { denied: true });
    if (d === "ask") {
      const reason = webRead
        ? `${risk!.reason}：这一轮读过网页，往外发送前确认一次`
        : r === "external" && mode === "auto"
          ? `${risk!.reason}（你这条消息没有提到部署或推送）`
          : (risk?.reason ?? (folders.length ? `涉及工作区以外的文件夹：${folders.join("、")}` : undefined));
      const canAlways = !r || r === "local" || r === "global";
      const a = await this.o.approve({ tool: c.name, description, reason, command: c.name === "run_command" ? String(args.command ?? "") : undefined, canAlways, ...(folders.length ? { folders } : {}) });
      if (a === "no") return end("用户拒绝了这个操作。请换一种做法，或者询问用户。", { denied: true });
      if (webRead) this.webOk = true;
      if (a === "always" && canAlways) {
        if (r) this.allowed.add(r);
        for (const f of folders) this.allowedDirs.add(f);
      }
    }
    const command = c.name === "run_command" ? String(args.command ?? "") : "";
    const remotes = r === "external" && /\bgit\s+push\b/i.test(command) ? remoteNames(this.o.root) : [];
    const before = remotes.length ? remoteRefs(this.o.root) : null;
    try {
      // Outside folders this call may use (docs/30): allowed earlier, just approved, or free in this mode.
    const dirs = [...this.allowedDirs, ...folders, ...toolchainDirs()];
    const out = await tool.run(args, { ...ctx, full: mode === "full", dirs, onOutput: (chunk) => this.o.onEvent({ type: "tool_output", id: c.id, chunk }) });
      if (out.plan) this.o.onEvent({ type: "plan", steps: out.plan });
      if (r === "external") {
        const op: ExternalOp = { at: Date.now(), command, reason: risk!.reason };
        if (before) {
          const pushed = pushedRefs(before, remoteRefs(this.o.root), remotes);
          if (pushed.length) op.pushed = pushed;
        }
        this.external.push(op);
        this.o.onEvent({ type: "external", op });
      }
      return end(out.output, { diff: out.diff });
    } catch (e) {
      return end(`出错：${(e as Error).message}`, { error: true });
    }
  }
}

/** The picture tool, offered only when a picture model is set (docs/13). */
export const IMAGE_TOOL: ToolSpec = {
  name: "generate_image",
  description:
    "Generate one picture with an AI image model and save it into the workspace (game sprites, backgrounds, icons, illustrations, hero images). Costs money: make only what the task needs, reuse pictures you already made, and reference the saved file from the code.",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "What to draw: subject, style, colors, background (e.g. a plain single-color background for sprites), no text unless needed." },
      path: { type: "string", description: "Where to save it, relative to the workspace, e.g. assets/player.png" },
      aspect: { type: "string", enum: ["1:1", "16:9", "9:16", "4:3", "3:4"], description: "Shape of the picture (default 1:1)." },
      reference: { type: "string", description: "Optional: a png/jpg/webp in the workspace to base it on (same character, same style)." },
    },
    required: ["prompt", "path"],
    additionalProperties: false,
  },
};

export { ApiError };

/** The promise's value, or null as soon as `signal` aborts (the promise is left to settle on its own). */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve, reject) => {
    const stop = () => resolve(null);
    signal.addEventListener("abort", stop, { once: true });
    p.then(
      (v) => (signal.removeEventListener("abort", stop), resolve(v)),
      (e) => (signal.removeEventListener("abort", stop), signal.aborted ? resolve(null) : reject(e)),
    );
  });
}
