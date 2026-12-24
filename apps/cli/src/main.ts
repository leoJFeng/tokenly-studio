/**
 * `tokenly` — Tokenly Studio on the command line (docs/02 §5).
 *   tokenly                 interactive coding agent in the current folder
 *   tokenly "task"          start with a task
 *   tokenly exec "task"     non-interactive (scripts); --yes approves non-dangerous steps
 *   tokenly chat            plain chat
 *   tokenly login [--key] | logout | status | resume [--last|<id>] | sessions
 */
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import pc from "picocolors";
import { attachSlashMenu, type SlashCommand } from "./slashmenu.ts";
import {
  Agent,
  apiBase,
  BUILTIN_MODELS,
  CHAT_SYSTEM_PROMPT,
  checkKey,
  clearLogin,
  costUsd,
  DEFAULT_AGENT_MODEL,
  DEFAULT_CHAT_MODEL,
  DEFAULT_SITE,
  listSessions,
  loadLogin,
  loadProviders,
  modelRoutes,
  ownModels,
  loadSession,
  MODE_LABEL,
  isMode,
  STUDIO_HOME,
  modelInfo,
  newSessionId,
  platform,
  webTurn,
  canWebSearch,
  loadPrefs,
  savePrefs,
  saveLogin,
  saveSession,
  startDeviceLogin,
  waitDeviceLogin,
  type AgentEvent,
  type ChatMessage,
  type ChatSummary,
  type Approval,
  type Item,
  type Login,
  type Mode,
  type SessionData,
} from "@tokenly-studio/core";

export const VERSION = "1.0.1";

type Opts = { model?: string; mode?: Mode; budget?: number; yes?: boolean; key?: boolean; site?: string; last?: boolean; web?: boolean; noBrowser?: boolean; positional: string[] };
export function parseArgs(argv: string[]): Opts {
  const o: Opts = { positional: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === "-m" || a === "--model") o.model = val();
    else if (a === "--mode") {
      const m = val();
      if (!isMode(m)) throw new Error(`--mode 只能是 read-only、ask、auto 或 full`);
      o.mode = m;
    } else if (a === "--budget") o.budget = Number(val());
    else if (a === "--yes" || a === "-y") o.yes = true;
    else if (a === "--key") o.key = true;
    else if (a === "--site") o.site = val();
    else if (a === "--last") o.last = true;
    else if (a === "--web") o.web = true;
    else if (a === "--no-web") o.web = false;
    else if (a === "--no-browser") o.noBrowser = true;
    else if (a === "-h" || a === "--help") o.positional.unshift("help");
    else if (a === "-v" || a === "--version") o.positional.unshift("version");
    else o.positional.push(a);
  }
  return o;
}

const HELP = `${pc.bold("Tokenly Studio")} ${VERSION} — 开源的编程助手和对话（Apache-2.0，github.com/leoJFeng/tokenly-studio）
模型来自 Tokenly 账号（tokenly login），或你在桌面版「服务商」里添加的其他平台（命令行共用）

用法
  tokenly                    在当前文件夹启动编程助手（交互）
  tokenly "任务描述"          直接开始一个任务
  tokenly exec "任务"         非交互运行（脚本用）；--yes 自动允许非危险操作
  tokenly chat               普通对话
  tokenly login [--key]      登录 Tokenly（浏览器确认；--key 粘贴已有 API key；--no-browser 不自动打开浏览器）
  tokenly logout | status
  tokenly sessions           本机保存的编程会话
  tokenly resume [--last|<编号>]

选项
  -m, --model <模型>          默认 ${DEFAULT_AGENT_MODEL}（登录了 Tokenly 时），否则第一个可用的模型
  --mode read-only|ask|auto|full
                             权限：只读 / 询问（默认）/ 自动 / 全权（什么都不问，见 docs/20）
  --budget <美元>             单次会话费用上限，默认不限
  --web / --no-web           联网搜索，只影响这一次。对话和编程助手默认都开，各自记住上次 /web 的选择；
                             模型自带搜索的用自己的；不带的用桌面版「联网搜索」里设置的搜索服务
  --site <地址>               默认 ${DEFAULT_SITE}

交互模式内输入 /help 查看命令。`;

// ── Terminal helpers ───────────────────────────────────────────────
const out = (s: string) => process.stdout.write(s);
const usd = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(n));

function ask(rl: readline.Interface, q: string): Promise<string> {
  return new Promise((res) => rl.question(q, (a) => res(a)));
}

/** Reads a secret without echoing it. */
function askSecret(q: string): Promise<string> {
  return new Promise((res) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const w = (rl as unknown as { _writeToOutput: (s: string) => void });
    let muted = false;
    w._writeToOutput = (s: string) => {
      if (!muted || s.includes("\n")) process.stdout.write(muted ? "\n" : s);
    };
    rl.question(q, (a) => {
      rl.close();
      res(a.trim());
    });
    muted = true;
  });
}

function printDiff(diff: string, max = 40) {
  const lines = diff.split("\n").filter((l) => !l.startsWith("===") && l.trim() !== "");
  for (const l of lines.slice(0, max)) {
    if (l.startsWith("+++") || l.startsWith("---")) continue;
    out("    " + (l.startsWith("+") ? pc.green(l) : l.startsWith("-") ? pc.red(l) : l.startsWith("@@") ? pc.cyan(l) : pc.dim(l)) + "\n");
  }
  if (lines.length > max) out(pc.dim(`    …（还有 ${lines.length - max} 行）\n`));
}

// ── Login ──────────────────────────────────────────────────────────
/** Tokenly's login, or null when the user works only with their own providers (added in the desktop app, docs/26). */
function requireSetup(): Login | null {
  const l = loadLogin();
  if (!l && !loadProviders().length) {
    console.error(`还没有可用的服务商。运行 ${pc.bold("tokenly login")} 登录 Tokenly（或 tokenly login --key 粘贴 API key），或在桌面版「服务商」里添加其他平台的 key（命令行共用）。`);
    process.exit(1);
  }
  return l;
}
const tokenlyClient = (l: Login | null) => (l ? { baseUrl: apiBase(l.site), key: l.key } : null);
/** The asked model; else the default when it is there (Tokenly); else the first one. */
function pickModel(asked: string | undefined, fallback: string, catalog: { id: string; agent?: boolean }[], agent = false) {
  if (asked) return asked;
  if (catalog.some((m) => m.id === fallback)) return fallback;
  return (agent ? catalog.find((m) => m.agent) : undefined)?.id ?? catalog[0]?.id ?? fallback;
}

async function login(o: Opts) {
  const site = (o.site ?? DEFAULT_SITE).replace(/\/+$/, "");
  if (o.key) {
    const key = await askSecret("粘贴你的 API key（不会显示）：");
    if (!key) return console.error("没有输入 key");
    try {
      const models = await checkKey(site, key);
      saveLogin({ key, site, method: "key" });
      console.log(pc.green("✓ 已登录") + pc.dim(`（${site}，可用 ${models.length} 个模型；key 保存在系统凭据库）`));
    } catch (e) {
      console.error(pc.red((e as Error).message));
      process.exitCode = 1;
    }
    return;
  }
  try {
    const d = await startDeviceLogin(site);
    console.log(`在浏览器里打开下面的地址，确认登录码 ${pc.bold(d.user_code)}：\n  ${pc.underline(d.verify_url)}`);
    if (!o.noBrowser) openBrowser(d.verify_url);
    console.log(pc.dim("等待确认…（Ctrl+C 取消）"));
    const l = await waitDeviceLogin(site, d);
    saveLogin(l);
    console.log(pc.green(`✓ 已登录${l.username ? `：${l.username}` : ""}`) + pc.dim("（key 保存在系统凭据库）"));
  } catch (e) {
    console.error(pc.red((e as Error).message));
    process.exitCode = 1;
  }
}

function openBrowser(url: string) {
  if (!/^https?:\/\//.test(url)) return;
  import("node:child_process").then(({ spawn }) => {
    const [cmd, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
    spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
  });
}

async function status() {
  const l = loadLogin();
  if (!l) return console.log("未登录");
  console.log(`已登录 ${l.username ?? ""}`.trim() + pc.dim(`（${l.method === "device" ? "浏览器确认" : "API key"}，${l.site}）`));
  try {
    if (l.method === "device") {
      const me = await platform(l.site, l.key).me();
      console.log(`余额 ${pc.bold(usd(me.balance_usd))}  ${pc.dim(`本月消费 ${usd(me.month_spend_usd)}`)}`);
    }
    const models = await checkKey(l.site, l.key);
    console.log(pc.dim(`可用模型：${models.join(", ")}`));
  } catch (e) {
    console.log(pc.red((e as Error).message));
  }
}

/** Live catalog from the platform when logged in by device (prices may change), else the built-in one. */
async function catalogFor(l: Login | null) {
  // The catalog is public: pasted-key logins get the live list (new models, web search modes) too.
  const tokenly = l ? await platform(l.site, l.key).models().catch(() => BUILTIN_MODELS) : [];
  return [...tokenly, ...ownModels(!!l, tokenly.find((m) => m.webMode === "tools")?.webPrice ?? 1)];
}

// ── Slash menu (docs/03, 2026-11-26) ──────────────────────────────
const modelChoices = (catalog: typeof BUILTIN_MODELS, forChat = false) => () =>
  catalog.map((m) => ({ value: m.id, desc: `${m.name} · $${m.price.in}/$${m.price.out} 每百万 token${m.agent && !forChat ? " · 适合编程" : ""}` }));
const agentCommands = (catalog: typeof BUILTIN_MODELS): SlashCommand[] => [
  { name: "model", desc: "切换模型", choices: modelChoices(catalog) },
  {
    name: "mode",
    desc: "权限：只读 / 询问 / 自动 / 全权",
    choices: () => [
      { value: "read-only", desc: "只读，不改文件不跑命令；读文件夹以外先问" },
      { value: "ask", desc: "删除、全局安装、推送部署、文件夹以外前询问（默认）" },
      { value: "auto", desc: "都不问（可撤销）；推送部署要你提过，改系统设置、写文件夹以外仍问" },
      { value: "full", desc: "全权：什么都不问（删整个盘、读网页后往外发除外）" },
    ],
  },
  { name: "web", desc: "联网搜索开 / 关" },
  { name: "compact", desc: "压缩上下文，省 token" },
  { name: "cost", desc: "本次会话的费用和 token" },
  { name: "undo", desc: "撤销上一步改动（文件或命令）", arg: "optional", choices: () => [{ value: "all", desc: "撤销本次会话全部改动" }] },
  { name: "new", desc: "新会话" },
  { name: "help", desc: "列出所有命令" },
  { name: "exit", desc: "退出" },
];
const chatCommands = (catalog: typeof BUILTIN_MODELS, sync: boolean): SlashCommand[] => [
  { name: "model", desc: "切换模型", choices: modelChoices(catalog, true) },
  { name: "web", desc: "联网搜索开 / 关" },
  { name: "new", desc: "新对话" },
  ...(sync
    ? ([
        { name: "history", desc: "最近的对话（和网页同步）" },
        { name: "open", desc: "打开 /history 里的某段对话", arg: "required" },
      ] as SlashCommand[])
    : []),
  { name: "help", desc: "列出所有命令" },
  { name: "exit", desc: "退出" },
];
function printCommands(cmds: SlashCommand[]) {
  for (const c of cmds) out(`  ${`/${c.name}${c.arg === "required" ? " <编号>" : c.choices ? " [选项]" : ""}`.padEnd(18)}${pc.dim(c.desc)}\n`);
  out(pc.dim("  输入 / 会弹出命令菜单：↑ ↓ 选择，Tab 或回车确认，Esc 关闭\n"));
}

// ── Coding agent ───────────────────────────────────────────────────
function render(e: AgentEvent, state: { streaming: boolean; showOutput: boolean }) {
  if (e.type === "text") {
    if (!state.streaming) {
      out("\n");
      state.streaming = true;
    }
    out(e.delta);
    return;
  }
  if (state.streaming && e.type !== "usage" && e.type !== "items") {
    out("\n");
    state.streaming = false;
  }
  if (e.type === "searching") out(pc.dim("  • 搜索网页…\n"));
  else if (e.type === "tool_start") out(pc.dim(`  • ${e.description}\n`));
  else if (e.type === "tool_output" && state.showOutput) out(pc.dim(e.chunk.replace(/^/gm, "    ")));
  else if (e.type === "tool_end") {
    if (e.denied) out(pc.yellow(`    ✗ ${e.output.split("\n")[0]}\n`));
    else if (e.error) out(pc.red(`    ✗ ${e.output.split("\n")[0]}\n`));
    else if (e.diff) {
      out(pc.dim(`    ${e.output}\n`));
      printDiff(e.diff);
    } else if (e.tool === "run_command") out(pc.dim(`    ${e.output.split("\n").at(-1)}\n`));
  } else if (e.type === "external") out(pc.yellow(`  对外操作（${e.op.reason}）：${e.op.command}${e.op.pushed?.length ? "（可在桌面版「对外操作」里推回去）" : ""}
`));
  else if (e.type === "plan") for (const s of e.steps) out(`  ${s.status === "completed" ? pc.green("✓") : s.status === "in_progress" ? pc.cyan("›") : pc.dim("○")} ${s.step}\n`);
  else if (e.type === "compacted") out(pc.dim(`  • 上下文较长，已把较早的内容压缩成摘要（${e.before} → ${e.after} 条）\n`));
  else if (e.type === "retry") out(pc.yellow(`  • 连接中断（${e.error}），${e.waitSec} 秒后重做这一步（第 ${e.attempt}/${e.of} 次），上面没写完的内容作废\n`));
  else if (e.type === "done" && e.stopped === "length") out(pc.yellow("  模型连续几次输出到长度上限（多半是思考太长）还没开始做事，已暂停。输入「继续」接着做，或换一个模型。\n"));
  else if (e.type === "done" && e.stopped === "repeat") out(pc.yellow("  助手连续多次重复同一个操作，可能卡住了，已暂停。可以给它新的提示，或输入「继续」。\n"));
  else if (e.type === "done" && e.stopped === "steps") out(pc.yellow("  已达到步数上限，任务暂停。输入「继续」可以接着做。\n"));
}

async function agentMode(o: Opts, first: string | undefined, resumeFrom?: SessionData, interactive = !!process.stdin.isTTY) {
  const l = requireSetup();
  const root = resumeFrom?.root ?? process.cwd();
  if (!fs.existsSync(root)) return console.error(`工作区不存在：${root}`);
  const catalog = await catalogFor(l);
  const routes = modelRoutes(() => tokenlyClient(l));
  const rl = interactive ? readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true }) : null;
  let abort: AbortController | null = null;
  const state = { streaming: false, showOutput: true };
  const session: SessionData = resumeFrom ?? {
    id: newSessionId(),
    title: "",
    root,
    model: pickModel(o.model, DEFAULT_AGENT_MODEL, catalog, true),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    items: [],
    usage: { input: 0, cached: 0, output: 0 },
    costUsd: 0,
  };
  const agent = new Agent({
    // Tokenly's models go to Tokenly, the user's own providers' to theirs (clientFor).
    client: tokenlyClient(l) ?? { baseUrl: "", key: "" },
    clientFor: routes.clientFor,
    webFor: routes.webFor,
    catalog,
    model: o.model ?? session.model,
    root,
    mode: o.mode ?? "ask",
    // Web search: on by default; --web / --no-web for this run, otherwise what /web was set to last time.
    web: o.web ?? loadPrefs().codeWeb ?? true,
    budgetUsd: o.budget && o.budget > 0 ? o.budget : undefined, // no limit unless --budget (0.5.0)
    items: session.items,
    cacheKey: session.id,
    // Undo for commands and 对外操作 (docs/20).
    snapshotDir: path.join(STUDIO_HOME(), "snapshots", session.id),
    external: session.external,
    approve: async (r): Promise<Approval> => {
      const always = r.canAlways ?? (!r.reason || !!r.folders?.length);
      if (!rl) {
        // --yes allows what 「本次都允许」 could: folders, deletes, global installs (docs/16, docs/20); never push or system changes.
        const ok = !!o.yes && always;
        const why = !always ? "，需要人工确认" : "，加 --yes 允许";
        out(pc.yellow(`  ${ok ? "自动允许" : `已拒绝（非交互模式${why}）`}：${r.description}\n`));
        return ok ? "yes" : "no";
      }
      if (state.streaming) out("\n");
      state.streaming = false;
      const why = r.reason ? pc.red(`（${r.reason}）`) : "";
      for (;;) {
        const a = (await ask(rl, `${pc.yellow("  需要确认")}${why}：${r.description}\n  ${pc.bold("[y]")} 允许  ${!always ? "" : pc.bold("[a]") + (r.folders?.length ? " 本次会话都允许这些文件夹  " : " 本次会话都允许  ")}${pc.bold("[n]")} 拒绝 › `)).trim().toLowerCase();
        if (a === "y" || a === "yes" || a === "") return "yes";
        if (a === "a" && always) return "always";
        if (a === "n" || a === "no") return "no";
      }
    },
    onBudget: async (spent) => {
      if (!rl) return false;
      const a = await ask(rl, pc.yellow(`  本次会话已花费 ${usd(spent)}，达到上限。继续？[y/N] › `));
      return a.trim().toLowerCase() === "y";
    },
    onEvent: (e) => render(e, state),
  });
  agent.cost = session.costUsd;
  agent.usage = session.usage;

  const save = () => {
    session.items = agent.items;
    session.model = agent.model.id;
    session.usage = agent.usage;
    session.costUsd = agent.cost;
    session.external = agent.external.length ? agent.external : undefined;
    session.updatedAt = Date.now();
    if (!session.title) session.title = (agent.items.find((i) => i.type === "user") as { text?: string } | undefined)?.text?.slice(0, 60) ?? "";
    if (session.items.length) saveSession(session);
  };

  const webLabel = () => (agent.web ? (canWebSearch(agent.model) ? "开" : "开（当前模型不支持）") : "关");
  const header = () =>
    out(`${pc.bold("Tokenly Studio")} ${pc.dim(VERSION)}  ${pc.dim("工作区")} ${root}\n${pc.dim("模型")} ${agent.model.name}  ${pc.dim("权限")} ${MODE_LABEL[agent.mode]}  ${pc.dim("联网")} ${webLabel()}  ${pc.dim("输入 /help 查看命令，Ctrl+C 中断")}\n`);

  async function runTask(text: string) {
    abort = new AbortController();
    const before = agent.cost;
    try {
      await agent.send(text, abort.signal);
    } catch (e) {
      out(pc.red(`\n  出错：${(e as Error).message}\n`));
    } finally {
      abort = null;
      if (state.streaming) out("\n");
      state.streaming = false;
      const u = agent.usage;
      out(pc.dim(`  本轮 ${usd(agent.cost - before)} · 累计 ${usd(agent.cost)} · 输入 ${k(u.input)}（缓存 ${k(u.cached)}）输出 ${k(u.output)}${agent.searches ? ` · 联网 ${agent.searches} 次` : ""}\n`));
      save();
    }
  }

  if (!rl) {
    // exec: one task, then exit
    if (!first) return console.error("用法：tokenly exec \"任务描述\"");
    await runTask(first);
    return;
  }

  process.on("SIGINT", () => {
    if (abort) {
      abort.abort();
      out(pc.yellow("\n  已中断\n"));
    } else {
      save();
      out("\n");
      process.exit(0);
    }
  });
  header();
  if (resumeFrom) out(pc.dim(`继续会话 ${resumeFrom.id}：${resumeFrom.title}\n`));
  if (first) await runTask(first);
  attachSlashMenu(rl, () => agentCommands(catalog));
  for (;;) {
    out("\n");
    const line = (await ask(rl, `${pc.cyan("›")} `)).trim();
    if (!line) continue;
    if (line.startsWith("/")) {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      const arg = rest.join(" ");
      if (cmd === "exit" || cmd === "quit") break;
      else if (cmd === "help" || cmd === "") printCommands(agentCommands(catalog));
      else if (cmd === "model") {
        if (!arg) for (const m of catalog) out(`  ${m.id === agent.model.id ? pc.cyan("›") : " "} ${m.id.padEnd(20)} ${pc.dim(`$${m.price.in}/$${m.price.out} 每百万 token${m.agent ? " · 适合编程" : ""}`)}\n`);
        else {
          agent.setModel(arg);
          out(`  模型：${modelInfo(arg).name}\n`);
        }
      } else if (cmd === "web") {
        agent.setWeb(!agent.web);
        savePrefs({ codeWeb: agent.web });
        out(`  联网搜索：${webLabel()}\n`);
      } else if (cmd === "mode") {
        if (isMode(arg)) agent.setMode(arg);
        out(`  权限：${MODE_LABEL[agent.mode]}\n`);
      } else if (cmd === "compact") out((await agent.compact(true).catch((e) => (out(pc.red(`  ${e.message}\n`)), false))) ? "" : "  无需压缩\n");
      else if (cmd === "cost") out(`  ${usd(agent.cost)} · 输入 ${k(agent.usage.input)}（缓存 ${k(agent.usage.cached)}）· 输出 ${k(agent.usage.output)}${agent.searches ? ` · 联网 ${agent.searches} 次（已计入）` : ""}\n`);
      else if (cmd === "undo") {
        try {
          if (arg === "all") out(`  已撤销 ${agent.checkpoints.undoAll()} 个文件的改动\n`);
          else out(`  ${agent.checkpoints.undoLast() ?? "没有可撤销的改动"}\n`);
        } catch (e) {
          out(pc.red(`  撤销失败：${(e as Error).message}\n`));
        }
      } else if (cmd === "new") {
        save();
        rl.close();
        return agentMode({ ...o, model: agent.model.id, mode: agent.mode, web: agent.web }, undefined);
      } else out(`  不认识的命令：/${cmd}\n`);
      continue;
    }
    await runTask(line);
  }
  save();
  rl.close();
}

// ── Plain chat ─────────────────────────────────────────────────────
async function chatMode(o: Opts) {
  const l = requireSetup();
  const catalog = await catalogFor(l);
  const routes = modelRoutes(() => tokenlyClient(l));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let model = modelInfo(pickModel(o.model, DEFAULT_CHAT_MODEL, catalog), catalog);
  // Web search: on by default; --web / --no-web for this run, otherwise what /web was set to last time.
  let web = o.web ?? loadPrefs().chatWeb ?? true;
  const items: Item[] = [];
  let cost = 0;
  // Device logins share history with the web Playground (docs/00 decision); pasted keys keep it local.
  const sync = l?.method === "device" ? platform(l.site, l.key) : null;
  let chatId: string | null = null;
  let messages: ChatMessage[] = [];
  let recent: ChatSummary[] = [];
  out(`${pc.bold("Tokenly Studio · 对话")}  ${pc.dim("模型")} ${model.name}  ${pc.dim(`/model 切换，/web 联网（${web ? "开" : "关"}），/new 新对话，${sync ? "/history 历史，" : ""}/exit 退出`)}\n`);
  if (!sync && l) out(pc.dim("（用 API key 登录时对话不同步到网页；用 tokenly login 浏览器登录可同步）\n"));
  attachSlashMenu(rl, () => chatCommands(catalog, !!sync));
  for (;;) {
    out("\n");
    const line = (await ask(rl, `${pc.cyan("›")} `)).trim();
    if (!line) continue;
    if (line === "/exit") break;
    if (line === "/help" || line === "/") {
      printCommands(chatCommands(catalog, !!sync));
      continue;
    }
    if (line === "/new") {
      items.length = 0;
      messages = [];
      chatId = null;
      out("  新对话\n");
      continue;
    }
    if (line === "/history" && sync) {
      recent = (await sync.listChats().catch((e) => (out(pc.red(`  ${e.message}\n`)), []))).slice(0, 15);
      recent.forEach((c, i) => out(`  ${pc.cyan(String(i + 1).padStart(2))}  ${c.title}  ${pc.dim(new Date(c.updated_at).toLocaleString("zh-CN"))}\n`));
      out(recent.length ? pc.dim("  /open 编号 继续某段对话\n") : "  还没有对话\n");
      continue;
    }
    if (line.startsWith("/open") && sync) {
      const c = recent[Number(line.slice(5).trim()) - 1];
      if (!c) {
        out("  先 /history，再 /open 编号\n");
        continue;
      }
      const full = await sync.getChat(c.id).catch(() => null);
      if (!full) {
        out(pc.red("  打开失败\n"));
        continue;
      }
      chatId = full.id;
      messages = full.messages;
      items.length = 0;
      for (const m of messages) if (!m.error) items.push(m.role === "user" ? { type: "user", text: m.content } : { type: "assistant", text: m.content });
      if (full.model) model = modelInfo(full.model, catalog);
      out(pc.dim(`  已打开「${full.title}」（${messages.length} 条），模型 ${model.name}\n`));
      for (const m of messages.slice(-2)) out(`${m.role === "user" ? pc.cyan("  你：") : "  助手："}${m.content.slice(0, 300)}${m.content.length > 300 ? "…" : ""}\n`);
      continue;
    }
    if (line === "/web") {
      web = !web;
      savePrefs({ chatWeb: web });
      const can = canWebSearch(model);
      out(`  联网搜索：${web ? "开" : "关"}${web && !can ? pc.dim("（当前模型不支持）") : ""}\n`);
      continue;
    }
    if (line === "/model" || line.startsWith("/model ")) {
      const id = line.slice(6).trim();
      if (id) model = modelInfo(id, catalog);
      else for (const m of catalog) out(`  ${m.id === model.id ? pc.cyan("›") : " "} ${m.id.padEnd(20)} ${pc.dim(`$${m.price.in}/$${m.price.out} 每百万 token`)}\n`);
      out(`  模型：${model.name}\n`);
      continue;
    }
    if (/^\/[a-z]+$/.test(line)) {
      out(`  不认识的命令：${line}（输入 / 看全部命令）\n`);
      continue;
    }
    items.push({ type: "user", text: line });
    out("\n");
    try {
      // GPT searches with its own tool; other models through the platform's search tools (FTokenly docs/23).
      const r = await webTurn(routes.clientFor(model), { model, system: CHAT_SYSTEM_PROMPT, items, web }, (e) => {
        if (e.type === "text") out(e.delta);
        else if (e.type === "searching") out(pc.dim(e.query ? `（搜索：${e.query}）\n` : "（搜索网页…）"));
      }, routes.webFor(model));
      const answer = r.items.filter((i) => i.type === "assistant") as { type: "assistant"; text: string }[];
      items.push(...answer);
      const c = costUsd(model, r.usage) + (r.searches * (model.webPrice ?? 14)) / 1000;
      cost += c;
      if (r.sources.length) out(pc.dim(`\n  来源：${r.sources.map((s) => s.url).join("  ")}`));
      out(pc.dim(`\n  ${usd(c)} · 累计 ${usd(cost)}\n`));
      messages.push(
        { role: "user", content: line },
        {
          role: "assistant",
          content: answer.map((a) => a.text).join(""),
          model: model.id,
          usage: { prompt_tokens: r.usage.input, completion_tokens: r.usage.output, prompt_tokens_details: { cached_tokens: r.usage.cached } },
          ...(r.searches ? { searches: r.searches } : {}),
          ...(r.sources.length ? { sources: r.sources } : {}),
        },
      );
      if (sync) {
        try {
          chatId ??= (await sync.createChat(line.slice(0, 30), model.id)).id;
          await sync.saveChat(chatId, model.id, "", messages);
        } catch (e) {
          out(pc.yellow(`  （同步到网页失败：${(e as Error).message}）\n`));
        }
      }
    } catch (e) {
      items.pop();
      out(pc.red(`  出错：${(e as Error).message}\n`));
    }
  }
  rl.close();
}

// ── Entry ──────────────────────────────────────────────────────────
export async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  const [cmd, ...rest] = o.positional;
  switch (cmd) {
    case "help":
      return console.log(HELP);
    case "version":
      return console.log(VERSION);
    case "login":
      return login(o);
    case "logout":
      clearLogin();
      return console.log("已退出登录（本机凭据已删除）。如需作废这把 key，请到 viptokenly.com 的「API key」页删除。");
    case "status":
      return status();
    case "chat":
      return chatMode(o);
    case "sessions": {
      const list = listSessions();
      if (!list.length) return console.log("还没有保存的会话");
      for (const s of list.slice(0, 30)) console.log(`${pc.cyan(s.id)}  ${new Date(s.updatedAt).toLocaleString("zh-CN")}  ${usd(s.costUsd)}  ${s.title}  ${pc.dim(s.root)}`);
      return;
    }
    case "resume": {
      const id = o.last ? listSessions()[0]?.id : rest[0];
      const s = id ? loadSession(id) : null;
      if (!s) return console.error(id ? `找不到会话 ${id}` : "用法：tokenly resume --last 或 tokenly resume <编号>（tokenly sessions 查看）");
      return agentMode(o, undefined, s);
    }
    case "exec": {
      const task = rest.join(" ") || (process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8"));
      return agentMode(o, task.trim(), undefined, false);
    }
    default:
      return agentMode(o, o.positional.join(" ") || undefined);
  }
}
