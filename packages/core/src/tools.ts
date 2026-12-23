/**
 * The agent's tools (docs/02 §4.2). Paths are confined to the workspace except in 「全权」 (docs/20); edits are recorded
 * for undo, commands are undoable through a snapshot of the workspace and delete to the Recycle Bin on Windows;
 * commands run in the workspace with secrets removed from the environment (only Tokenly's own in 「全权」).
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import type { ToolSpec } from "./api.ts";
import type { Checkpoints } from "./checkpoint.ts";
import { commandRisk, isUnder, mutates, outsideFolders, outsidePath, type RiskInfo, type ToolKind } from "./policy.ts";

export type ToolContext = {
  root: string;
  checkpoints: Checkpoints;
  /** 「全权」 (docs/20): file tools take any path, and commands keep every variable but Tokenly's own key. */
  full?: boolean;
  /** Folders outside the workspace the file tools may use in this call: approved by the user, or free (docs/30). */
  dirs?: string[];
  signal?: AbortSignal;
  /** Live command output. */
  onOutput?: (chunk: string) => void;
};
/** `changed`: files a command changed (it is then one undo step, docs/20). */
export type ToolOutcome = { output: string; diff?: string; plan?: PlanStep[]; changed?: number };
export type PlanStep = { step: string; status: "pending" | "in_progress" | "completed" };
export type Tool = {
  spec: ToolSpec;
  kind: ToolKind;
  /** One line for the UI, e.g. "读取 src/a.ts". */
  describe(args: Record<string, unknown>): string;
  /** What could go wrong (docs/20), or null for an ordinary call. */
  risk?(args: Record<string, unknown>, ctx: ToolContext): RiskInfo | null;
  /** Whether it deletes or moves something (outside folders then ask in 「自动」). */
  mutates?(args: Record<string, unknown>): boolean;
  /** Folders outside the workspace it names that are not yet allowed (asked once each, docs/16). */
  outside?(args: Record<string, unknown>, ctx: ToolContext, allowed: Iterable<string>): string[];
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome>;
};

const IGNORE = new Set([".git", "node_modules", "dist", "build", ".next", "out", "coverage", "__pycache__", ".venv", "venv", "target", ".idea", ".vs", "bin", "obj"]);
const MAX_OUTPUT = 40_000; // characters per tool result (~10K tokens)
/**
 * Command output kept for the model (docs/16 §6): every later step sends it again, and the new part of a request is
 * the part no cache covers. Like Codex and Claude Code, keep the start and more of the end (errors and summaries are
 * usually last) and say how to see the rest.
 */
export const COMMAND_HEAD = 4_000;
export const COMMAND_TAIL = 12_000;
export function truncateCommand(s: string) {
  if (s.length <= COMMAND_HEAD + COMMAND_TAIL) return s;
  const cut = s.length - COMMAND_HEAD - COMMAND_TAIL;
  return `${s.slice(0, COMMAND_HEAD)}\n\n…（输出太长，中间省略 ${cut} 个字符。要看其中的内容，用 Select-String / grep 过滤后再运行，或把输出写到文件再用 read_file 分段读）…\n\n${s.slice(-COMMAND_TAIL)}`;
}

export class PathError extends Error {}

/** Real absolute path of `p` (relative paths start at the workspace, ~ is home). Follows symlinks of existing parents. */
export function realPath(root: string, p: unknown): string {
  if (typeof p !== "string" || !p.trim()) throw new PathError("缺少路径");
  const realRoot = fs.realpathSync(root);
  let abs = path.resolve(realRoot, p.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  // Resolve the deepest existing ancestor, so a symlink cannot point outside.
  let probe = abs;
  const rest: string[] = [];
  while (!fs.existsSync(probe)) {
    rest.unshift(path.basename(probe));
    const up = path.dirname(probe);
    if (up === probe) break;
    probe = up;
  }
  return path.join(fs.realpathSync(probe), ...rest);
}
const outsideOf = (root: string, abs: string) => {
  const rel = path.relative(fs.realpathSync(root), abs);
  return rel.startsWith("..") || path.isAbsolute(rel);
};
/** Absolute path of `p` inside the workspace, or throws. Follows symlinks of existing parents. */
export function inside(root: string, p: unknown): string {
  const abs = realPath(root, p);
  if (outsideOf(root, abs)) throw new PathError(`路径在工作区之外：${p}`);
  if (path.relative(fs.realpathSync(root), abs).split(path.sep)[0] === ".git") throw new PathError("不能直接操作 .git 目录");
  return abs;
}
/**
 * `p` inside the workspace, in a folder of `ctx.dirs` (outside folders allowed for this call, docs/30), or anywhere in
 * 「全权」. Relative paths start at the workspace.
 */
export function resolvePath(ctx: { root: string; full?: boolean; dirs?: string[] }, p: unknown): string {
  if (ctx.full) {
    if (typeof p !== "string" || !p.trim()) throw new PathError("缺少路径");
    return path.resolve(fs.realpathSync(ctx.root), p.trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  }
  const abs = realPath(ctx.root, p);
  if (!outsideOf(ctx.root, abs)) return inside(ctx.root, p);
  if (ctx.dirs?.some((d) => isUnder(abs, d))) return abs;
  throw new PathError(`路径在工作区之外：${p}（用户没有同意访问这个文件夹）`);
}
/** The tool's `outside` (docs/30): the folder of its path when that is outside the workspace and not yet allowed. */
const pathOutside =
  (key: string, write: boolean, dflt?: string) =>
  (a: Record<string, unknown>, ctx: ToolContext, allowed: Iterable<string>): string[] => {
    const f = outsidePath(realPath(ctx.root, a[key] ?? dflt), fs.realpathSync(ctx.root), allowed, write);
    return f ? [f] : [];
  };
const relOf = (root: string, abs: string) => {
  const r = path.relative(fs.realpathSync(root), abs);
  return r.startsWith("..") || path.isAbsolute(r) ? abs.replace(/\\/g, "/") : r.replace(/\\/g, "/") || ".";
};

export function truncate(s: string, max = MAX_OUTPUT) {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n\n…（中间省略 ${s.length - max} 个字符）…\n\n${s.slice(-half)}`;
}

const isBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

function walk(dir: string, depth: number, out: string[], root: string, limit: number) {
  if (out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (out.length >= limit) return;
    const abs = path.join(dir, e.name);
    // Skipped folders are still named, so the model does not think they are missing (docs/30).
    if (IGNORE.has(e.name)) {
      if (e.isDirectory() && e.name !== ".git") out.push(relOf(root, abs) + "/ （内容已跳过，需要时直接 list_dir 这个路径）");
      continue;
    }
    out.push(relOf(root, abs) + (e.isDirectory() ? "/" : ""));
    if (e.isDirectory() && depth > 1) walk(abs, depth - 1, out, root, limit);
  }
}

/**
 * search runs in the desktop's main process: a synchronous walk of a big folder (a whole drive in 全权) froze the
 * window (docs/22). So the walk is async, bounded by time and the stop button (no file cap: a big project is fine).
 */
export const SEARCH_LIMITS = { ms: 20_000 };
async function* files(dir: string): AsyncGenerator<string> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (IGNORE.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) yield* files(abs);
    else if (e.isFile()) yield abs;
  }
}

/** ripgrep without blocking: stopped at the time limit or by the stop button. */
function runRg(rg: string, args: string[], cwd: string, signal?: AbortSignal): Promise<{ stdout: string; cut: string }> {
  return new Promise((resolve) => {
    const p = spawn(rg, args, { cwd, windowsHide: true });
    let stdout = "";
    let cut = "";
    const stop = (why: string) => {
      cut ||= why;
      p.kill();
    };
    const timer = setTimeout(() => stop(`搜索超过 ${SEARCH_LIMITS.ms / 1000} 秒被停下`), SEARCH_LIMITS.ms);
    const onAbort = () => stop("已停止");
    signal?.addEventListener("abort", onAbort, { once: true });
    p.stdout.setEncoding("utf8");
    p.stdout.on("data", (d: string) => {
      stdout += d;
      if (stdout.length > 10 * 1024 * 1024) stop("匹配太多");
    });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ stdout, cut });
    };
    p.on("close", done);
    p.on("error", done);
  });
}

let rgPath: string | null | undefined;
function findRg() {
  if (rgPath !== undefined) return rgPath;
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["rg"], { encoding: "utf8" });
  rgPath = r.status === 0 ? r.stdout.split(/\r?\n/)[0].trim() || null : null;
  return rgPath;
}

function diffOf(root: string, abs: string, before: string, after: string) {
  const name = relOf(root, abs);
  return createTwoFilesPatch(name, name, before, after, "", "", { context: 2 }).split("\n").slice(2).join("\n");
}
const stats = (d: string) => {
  const lines = d.split("\n");
  return `+${lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length} −${lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length}`;
};

/** Environment for commands: everything except credentials; in 「全权」 everything except Tokenly's own key (docs/20). */
export function scrubbedEnv(env: NodeJS.ProcessEnv = process.env, full = false) {
  const out: NodeJS.ProcessEnv = {};
  const drop = full ? /TOKENLY/i : /TOKENLY|API_KEY|_TOKEN$|^TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|^AZURE_|^OPENAI_/i;
  for (const [k, v] of Object.entries(env)) if (!drop.test(k)) out[k] = v;
  return out;
}

/**
 * Put before every PowerShell command (docs/20): Remove-Item, and so rm / del / rd / ri, sends files and folders to
 * the Recycle Bin instead of deleting them. Other providers (Env:, HKCU:…) and -Filter / -Include / -Exclude keep the
 * real cmdlet. Deletes through cmd, git, Python or Node are not covered (the workspace snapshot still is).
 */
export const RECYCLE_PS = String.raw`function global:Remove-Item {
  [CmdletBinding(DefaultParameterSetName = 'Path', SupportsShouldProcess = $true)]
  param(
    [Parameter(ParameterSetName = 'Path', Position = 0, ValueFromPipeline = $true, ValueFromPipelineByPropertyName = $true)][string[]]$Path,
    [Parameter(ParameterSetName = 'LiteralPath', Mandatory = $true, ValueFromPipelineByPropertyName = $true)][Alias('PSPath', 'LP')][string[]]$LiteralPath,
    [string]$Filter, [string[]]$Include, [string[]]$Exclude, [switch]$Recurse, [switch]$Force, [pscredential]$Credential, [string]$Stream
  )
  begin { $todo = New-Object System.Collections.Generic.List[string]; $other = @() }
  process {
    $lit = $PSCmdlet.ParameterSetName -eq 'LiteralPath'
    foreach ($p in $(if ($lit) { $LiteralPath } else { $Path })) {
      $items = if ($lit) { Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue } else { Get-Item -Path $p -Force -ErrorAction SilentlyContinue }
      if (-not $items) { Write-Error -Message ('Cannot find path ' + $p + ' because it does not exist.') -Category ObjectNotFound; continue }
      foreach ($i in @($items)) {
        if ($i.PSProvider.Name -ne 'FileSystem' -or $Filter -or $Include -or $Exclude -or $Stream) { $other += $i.PSPath; continue }
        if ($i.PSIsContainer -and -not $Recurse -and @(Get-ChildItem -LiteralPath $i.FullName -Force).Count) { Write-Error -Message ('The directory ' + $i.FullName + ' is not empty; use -Recurse.'); continue }
        $todo.Add($i.FullName)
      }
    }
  }
  end {
    if ($other.Count) { $a = @{} + $PSBoundParameters; [void]$a.Remove('Path'); [void]$a.Remove('LiteralPath'); Microsoft.PowerShell.Management\Remove-Item -LiteralPath $other @a }
    if (-not $todo.Count) { return }
    if (-not ('TkRecycle' -as [type])) {
      Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class TkRecycle {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct Op { public IntPtr hwnd; public uint func; public string from; public string to; public ushort flags; public bool aborted; public IntPtr map; public string title; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SHFileOperation(ref Op op);
  public static int Delete(string[] paths) {
    var op = new Op { func = 3, from = string.Join("\0", paths) + "\0\0", flags = 0x0040 | 0x0010 | 0x0400 | 0x0004 };
    return SHFileOperation(ref op);
  }
}
'@
    }
    $r = [TkRecycle]::Delete($todo.ToArray())
    if ($r -ne 0) { Write-Error -Message ('Delete failed (code ' + $r + '): ' + ($todo -join ', ')) }
  }
}
`;

/** Commands that only look (no snapshot needed before them): one simple command, no redirection or chaining. */
const LOOKS = /^\s*(git\s+(status|diff|log|show|rev-parse|ls-files|remote(\s+-v)?|branch(\s+-(a|r|v|vv))?)\b|ls|dir|cat|type|gc|gci|Get-ChildItem|Get-Content|Get-Item|Select-String|sls|rg|grep|findstr|echo|Write-Output|pwd|where(\.exe)?|which|Get-Command|Test-Path|node\s+(-v|--version)|npm\s+(-v|--version|ls|list|view|outdated))\b/i;
export const onlyLooks = (command: string) => LOOKS.test(command) && !/[;&|>`]|\$\(/.test(command);

export function shellFor(platform = process.platform): [string, string[]] {
  return platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]] : ["/bin/sh", ["-c"]];
}

/** After the shell exits, how long to wait for output still in the pipes before returning. */
const EXIT_GRACE_MS = 1500;

export const TOOLS: Record<string, Tool> = {
  list_dir: {
    kind: "read",
    spec: {
      name: "list_dir",
      description: "List files and folders (skips .git, node_modules, build output). Use depth 1–3.",
      parameters: { type: "object", properties: { path: { type: "string", description: "Folder relative to the workspace (or an absolute path outside it), default ." }, depth: { type: "integer", minimum: 1, maximum: 4 } } },
    },
    describe: (a) => `列出 ${a.path ?? "."}`,
    outside: pathOutside("path", false, "."),
    async run(a, ctx) {
      const dir = resolvePath(ctx, a.path ?? ".");
      const out: string[] = [];
      walk(dir, Math.min(4, Math.max(1, Number(a.depth) || 2)), out, ctx.root, 500);
      return { output: out.length ? out.join("\n") + (out.length >= 500 ? "\n…（只列出前 500 项）" : "") : "（空目录）" };
    },
  },
  read_file: {
    kind: "read",
    spec: {
      name: "read_file",
      description: "Read a text file with line numbers. For large files pass start_line / end_line.",
      parameters: { type: "object", properties: { path: { type: "string" }, start_line: { type: "integer", minimum: 1 }, end_line: { type: "integer", minimum: 1 } }, required: ["path"] },
    },
    describe: (a) => `读取 ${a.path}${a.start_line ? `:${a.start_line}-${a.end_line ?? ""}` : ""}`,
    outside: pathOutside("path", false),
    async run(a, ctx) {
      const f = resolvePath(ctx, a.path);
      const buf = fs.readFileSync(f);
      if (isBinary(buf)) return { output: `（二进制文件，${buf.length} 字节）` };
      const lines = buf.toString("utf8").split(/\r?\n/);
      const start = Math.max(1, Number(a.start_line) || 1);
      const end = Math.min(lines.length, Number(a.end_line) || start + 1999);
      const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join("\n");
      const more = end < lines.length ? `\n…（共 ${lines.length} 行，用 start_line / end_line 读其余部分）` : "";
      return { output: truncate(body) + more };
    },
  },
  search: {
    kind: "read",
    spec: {
      name: "search",
      description: "Search file contents with a regular expression (case-insensitive). Optional path to limit the folder and glob like *.ts.",
      parameters: { type: "object", properties: { pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" } }, required: ["pattern"] },
    },
    describe: (a) => `搜索 "${a.pattern}"${a.path ? ` 于 ${a.path}` : ""}`,
    outside: pathOutside("path", false, "."),
    async run(a, ctx) {
      const dir = resolvePath(ctx, a.path ?? ".");
      const pattern = String(a.pattern ?? "");
      const rg = findRg();
      if (rg) {
        const args = ["--line-number", "--no-heading", "--color=never", "-i", "--max-count=20", "--max-columns=300", ...(a.glob ? ["--glob", String(a.glob)] : []), "--", pattern, dir];
        const r = await runRg(rg, args, ctx.root, ctx.signal);
        const out = r.stdout.split(/\r?\n/).filter(Boolean).slice(0, 200).map((l) => l.replace(fs.realpathSync(ctx.root) + path.sep, "").replace(/\\/g, "/"));
        const note = r.cut ? `\n…（${r.cut}，结果不全；请用 path 缩小到具体文件夹再搜）` : "";
        return { output: (out.length ? out.join("\n") : "没有匹配") + note };
      }
      let re: RegExp;
      try {
        re = new RegExp(pattern, "i");
      } catch {
        re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      }
      const glob = a.glob ? new RegExp("^" + String(a.glob).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i") : null;
      const hits: string[] = [];
      const deadline = Date.now() + SEARCH_LIMITS.ms;
      let cut = "";
      for await (const f of files(dir)) {
        if (hits.length >= 200) break;
        if (ctx.signal?.aborted) {
          cut = "已停止";
          break;
        }
        if (Date.now() > deadline) {
          cut = `搜索超过 ${SEARCH_LIMITS.ms / 1000} 秒被停下`;
          break;
        }
        if (glob && !glob.test(path.basename(f))) continue;
        let buf: Buffer;
        try {
          if ((await fs.promises.stat(f)).size > 2_000_000) continue;
          buf = await fs.promises.readFile(f);
        } catch {
          continue;
        }
        if (isBinary(buf)) continue;
        const lines = buf.toString("utf8").split(/\r?\n/);
        let n = 0;
        for (let i = 0; i < lines.length && n < 20 && hits.length < 200; i++)
          if (re.test(lines[i])) {
            hits.push(`${relOf(ctx.root, f)}:${i + 1}:${lines[i].slice(0, 300)}`);
            n++;
          }
      }
      const note = cut ? `\n…（${cut}，结果不全；请用 path 缩小到具体文件夹再搜）` : "";
      return { output: (hits.length ? hits.join("\n") + (hits.length >= 200 ? "\n…（只显示前 200 条）" : "") : "没有匹配") + note };
    },
  },
  edit_file: {
    kind: "write",
    spec: {
      name: "edit_file",
      description: "Replace an exact piece of text in a file. old_string must match exactly once (include enough surrounding lines), unless replace_all is true.",
      parameters: { type: "object", properties: { path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" }, replace_all: { type: "boolean" } }, required: ["path", "old_string", "new_string"] },
    },
    describe: (a) => `修改 ${a.path}`,
    outside: pathOutside("path", true),
    async run(a, ctx) {
      const f = resolvePath(ctx, a.path);
      if (!fs.existsSync(f)) return { output: "文件不存在；新建文件请用 write_file" };
      const raw = fs.readFileSync(f, "utf8");
      const crlf = raw.includes("\r\n");
      const before = raw.replace(/\r\n/g, "\n");
      const oldS = String(a.old_string ?? "").replace(/\r\n/g, "\n");
      const newS = String(a.new_string ?? "").replace(/\r\n/g, "\n");
      if (!oldS) return { output: "old_string 不能为空" };
      const count = before.split(oldS).length - 1;
      if (count === 0) return { output: "没有找到 old_string（必须与文件内容完全一致，先用 read_file 看准）" };
      if (count > 1 && !a.replace_all) return { output: `old_string 出现了 ${count} 次，请多带几行上下文让它唯一，或设 replace_all` };
      const after = a.replace_all ? before.split(oldS).join(newS) : before.replace(oldS, () => newS);
      ctx.checkpoints.record(`修改 ${relOf(ctx.root, f)}`, [f]);
      fs.writeFileSync(f, crlf ? after.replace(/\n/g, "\r\n") : after);
      const d = diffOf(ctx.root, f, before, after);
      return { output: `已修改 ${relOf(ctx.root, f)}（${stats(d)}）`, diff: d };
    },
  },
  write_file: {
    kind: "write",
    spec: {
      name: "write_file",
      description: "Create a file, or replace a whole file. Prefer edit_file for changes to existing files.",
      parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    },
    describe: (a) => `写入 ${a.path}`,
    outside: pathOutside("path", true),
    async run(a, ctx) {
      const f = resolvePath(ctx, a.path);
      const existed = fs.existsSync(f);
      const before = existed ? fs.readFileSync(f, "utf8") : "";
      const content = String(a.content ?? "");
      ctx.checkpoints.record(`${existed ? "覆盖" : "新建"} ${relOf(ctx.root, f)}`, [f]);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
      const d = diffOf(ctx.root, f, before, content);
      return { output: `已${existed ? "覆盖" : "新建"} ${relOf(ctx.root, f)}（${stats(d)}）`, diff: d };
    },
  },
  run_command: {
    kind: "command",
    spec: {
      name: "run_command",
      description: "Run a shell command in the workspace folder (PowerShell on Windows, sh elsewhere) and get its output and exit code. Not interactive: pass flags so it never waits for input.",
      parameters: { type: "object", properties: { command: { type: "string" }, timeout_sec: { type: "integer", minimum: 1, maximum: 1800 } }, required: ["command"] },
    },
    describe: (a) => `运行 ${String(a.command ?? "").slice(0, 120)}`,
    risk: (a) => commandRisk(String(a.command ?? "")),
    mutates: (a) => mutates(String(a.command ?? "")),
    outside: (a, ctx, allowed) => outsideFolders(String(a.command ?? ""), fs.realpathSync(ctx.root), allowed),
    async run(a, ctx) {
      const command = String(a.command ?? "");
      // Undo for commands (docs/20): the workspace is saved first; the step stays only if the command changed files.
      const snap = onlyLooks(command) ? null : ctx.checkpoints?.beforeCommand(`运行 ${command.slice(0, 80)}`);
      const r = await runShell(command, a, ctx);
      const changed = snap?.after() ?? [];
      return changed.length ? { ...r, changed: changed.length } : r;
    },
  },
  update_plan: {
    kind: "other",
    spec: {
      name: "update_plan",
      description: "Keep a short task list for multi-step work; send the whole list each time.",
      parameters: {
        type: "object",
        properties: { steps: { type: "array", items: { type: "object", properties: { step: { type: "string" }, status: { type: "string", enum: ["pending", "in_progress", "completed"] } }, required: ["step", "status"] } } },
        required: ["steps"],
      },
    },
    describe: () => "更新计划",
    async run(a) {
      const plan = (Array.isArray(a.steps) ? a.steps : []).slice(0, 20).map((s: { step?: unknown; status?: unknown }) => ({
        step: String(s.step ?? ""),
        status: (["pending", "in_progress", "completed"].includes(String(s.status)) ? s.status : "pending") as PlanStep["status"],
      }));
      return { output: "计划已更新", plan };
    },
  },
};

/** Runs one command in the workspace: PowerShell on Windows (deletes go to the Recycle Bin), sh elsewhere. */
function runShell(command: string, a: Record<string, unknown>, ctx: ToolContext): Promise<ToolOutcome> {
  const [sh, pre] = shellFor();
  const script = process.platform === "win32" ? `${RECYCLE_PS}\n${command}` : command;
  return new Promise((resolve) => {
    const p = spawn(sh, [...pre, script], { cwd: ctx.root, env: scrubbedEnv(process.env, ctx.full), windowsHide: true });
    let out = "";
    const add = (b: Buffer) => {
      const s = b.toString("utf8");
      ctx.onOutput?.(s);
      out += s;
      if (out.length > MAX_OUTPUT * 4) out = out.slice(0, MAX_OUTPUT * 2) + out.slice(-MAX_OUTPUT * 2);
    };
    p.stdout.on("data", add);
    p.stderr.on("data", add);
    // Windows: p.kill() ends only the shell; taskkill /T takes what it started too.
    const kill = () => {
      if (process.platform === "win32" && p.pid && p.exitCode === null) spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true }).on("error", () => p.kill());
      else p.kill();
    };
    const timer = setTimeout(kill, (Number(a.timeout_sec) || 600) * 1000);
    ctx.signal?.addEventListener("abort", kill, { once: true });
    let done = false;
    const finish = (output: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", kill);
      resolve({ output });
    };
    const result = (code: number | null, sig: NodeJS.Signals | null) => `${truncateCommand(out.trim()) || "（无输出）"}\n[退出码 ${code ?? sig}]`;
    p.on("error", (e) => finish(`无法运行：${e.message}`));
    p.on("close", (code, sig) => finish(result(code, sig)));
    // A process the command left running (the Gradle daemon, a server started in the background) keeps the
    // output pipes open, so "close" may never come: once the shell itself has exited, take the output so far.
    p.on("exit", (code, sig) => {
      setTimeout(() => {
        if (done) return;
        p.stdout.destroy();
        p.stderr.destroy();
        finish(result(code, sig) + "\n（命令已结束；它启动的后台进程还在运行，例如 Gradle 守护进程）");
      }, EXIT_GRACE_MS);
    });
  });
}
