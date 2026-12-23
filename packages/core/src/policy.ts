/**
 * Approval policy (docs/02 §4.2, docs/20). Windows has no OS sandbox for agents (docs/01), so safety comes from:
 * what a command is (its risk), the mode the user picked, workspace-only paths below 「全权」, and undo — edits,
 * a snapshot of the workspace before each command, and deletes that go to the Recycle Bin.
 */
import os from "node:os";
import path from "node:path";

/** 只读 / 询问 / 自动 / 全权 (docs/20). */
export type Mode = "read-only" | "ask" | "auto" | "full";
export const MODES: Mode[] = ["read-only", "ask", "auto", "full"];
export const isMode = (v: unknown): v is Mode => MODES.includes(v as Mode);
export const MODE_LABEL: Record<Mode, string> = { "read-only": "只读", ask: "询问", auto: "自动", full: "全权" };

export type ToolKind = "read" | "write" | "command" | "other";
export type Decision = "allow" | "ask" | "deny";

/**
 * What a command could do that matters for approval (docs/20):
 * - floor: wipes a whole drive, the home folder or the system: refused in every mode.
 * - system: system settings, more rights, download-and-run.
 * - external: reaches beyond this computer: push, publish, deploy, upload, ssh.
 * - local: deletes trees or rewrites local git history (undoable through the snapshot).
 * - global: installs or removes tools for the whole computer.
 */
export type Risk = "floor" | "system" | "external" | "local" | "global";
export type RiskInfo = { risk: Risk; reason: string };

const SEG = String.raw`[^|;&\n]*`; // the rest of one command in a line
const RULES: [Risk, RegExp, string][] = [
  ["system", /\b(shutdown|reboot|Stop-Computer|Restart-Computer)\b/i, "关机或重启"],
  ["system", /\b(reg(\.exe)?\s+(add|delete|import)|(Set|New|Remove)-ItemProperty\s+(-Path\s+)?['"]?HK|bcdedit|netsh|Set-ExecutionPolicy|setx|schtasks|sc(\.exe)?\s+(config|create|delete)|Set-Service)\b/i, "修改系统设置"],
  ["system", /(curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^|]*\|\s*(sh|bash|iex|Invoke-Expression|python|node)\b/i, "下载并执行"],
  ["system", /\bsudo\b|\brunas\b|Start-Process[^|]*-Verb\s+RunAs/i, "提升权限"],
  ["system", /\bchmod\s+-R\b|\bchown\s+-R\b|\bicacls\b|\btakeown\b/i, "批量改权限"],
  ["system", /:\(\)\s*\{|\bdd\s+if=/i, "危险命令"],
  ["external", /\bgit\s+push\b/i, "推送 git 到远程"],
  ["external", new RegExp(String.raw`\b(npm|pnpm|yarn)\s+publish\b|\bdocker\s+push\b|\btwine\s+upload\b|\bcargo\s+publish\b|\bdotnet\s+nuget\s+push\b|\bgh\s+(release\s+(create|upload)|pr\s+merge)\b`, "i"), "发布到外部"],
  [
    "external",
    new RegExp(
      String.raw`\b(vercel|netlify|wrangler|flyctl|fly|firebase|railway|surge|heroku|eas)\b${SEG}\b(deploy|publish|--prod|up|submit)\b|\bkubectl\s+(apply|create|delete|rollout|set|scale|replace|patch)\b|\bhelm\s+(install|upgrade|uninstall|rollback)\b|\bterraform\s+(apply|destroy)\b|\bpulumi\s+(up|destroy)\b|\b(npm|pnpm|yarn)\s+(run\s+)?(deploy|release)\b|\bdeploy\.(sh|ps1|cmd|bat)\b|\b(aws|gcloud|az)\b${SEG}\b(deploy|publish)\b`,
      "i",
    ),
    "部署",
  ],
  ["external", new RegExp(String.raw`\b(ssh|scp|sftp)\s|\brsync\b${SEG}\S+:\S*|\baws\s+s3\s+(cp|sync|mv|rm)\b|\bgsutil\s+(cp|rsync|mv|rm)\b|\brclone\s+(copy|sync|move|delete)\b|\baz\s+storage\b${SEG}\bupload\b|\bcurl\b${SEG}(\s-T\s|--upload-file|\s-F\s|--form\b|--data-binary\s+@|\s-d\s+@)|\b(Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\b${SEG}-InFile\b`, "i"), "上传或连接远程主机"],
  ["local", /\brm\s+(-[a-z]*r[a-z]*f?|-[a-z]*f[a-z]*r)\b|\brm\s+-r\b/i, "递归删除"],
  ["local", /\bRemove-Item\b[^|;]*-Recurse|\b(rd|rmdir)\s+\/s\b|\bdel\s+\/[sq]/i, "递归删除"],
  ["local", /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|checkout\s+--\s|restore\s+\.|branch\s+-D|rebase|filter-branch|stash\s+(drop|clear))/i, "改写本地 git 历史"],
  [
    "global",
    new RegExp(String.raw`\b(npm|pnpm)\s+(i|install|add|uninstall|un|rm|remove)\b${SEG}\s(-g|--global)\b|\byarn\s+global\b|\bpip3?\s+install\b${SEG}--user\b|\bpipx\s+install\b|\b(winget|choco|scoop)\s+(install|uninstall|upgrade)\b|\bcargo\s+install\b|\bgo\s+install\b|\bdotnet\s+tool\s+install\b${SEG}(-g|--global)\b|\b(Install-Module|Install-Package)\b|\bbrew\s+(install|uninstall)\b`, "i"),
    "全局安装",
  ],
];

const DISK = /\bformat(\.com)?\s+[a-z]:|\b(Format-Volume|Clear-Disk|Initialize-Disk|diskpart|mkfs(\.\w+)?)\b|\bdd\b[^|;&\n]*\bof=\/dev\/|\bcipher(\.exe)?\s+\/w/i;
const DELETE_VERB = /^(&\s*)?(rm|del|erase|rd|rmdir|ri|Remove-Item)(\.exe)?$/i;

/** Drive roots, the home folder and its parent, and the system folders: a delete aimed at one is never run (docs/20). */
function criticalDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  const list = [home, path.dirname(home), env.SystemRoot, env.windir, env.ProgramFiles, env["ProgramFiles(x86)"], env.ProgramData];
  if (process.platform !== "win32") list.push("/usr", "/etc", "/bin", "/sbin", "/boot", "/var", "/lib", "/opt", "/System", "/Library", "/Applications");
  return [...new Set(list.filter((x): x is string => !!x).map(norm))];
}
/** Expands ~, $HOME, $env:X, ${env:X} and %X% the way the shell would, for the paths a delete names. */
function expand(word: string, env: NodeJS.ProcessEnv, home: string) {
  const get = (k: string) => (/^(home|userprofile)$/i.test(k) ? home : (Object.entries(env).find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1] ?? ""));
  return word
    .replace(/^~(?=$|[\\/])/, home)
    .replace(/\$\{env:([\w()]+)\}|\$env:([\w]+)|%([\w()]+)%|\$\{?(HOME)\}?/gi, (_m, a, b, c, d) => get(a ?? b ?? c ?? d));
}
/** The floor (docs/20): formats a disk, or deletes a drive, the home folder or a system folder. */
export function wipeReason(command: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  if (DISK.test(command)) return "格式化或清空磁盘";
  const critical = criticalDirs(env, home);
  for (const seg of command.split(/[|;&\n]+|&&|\|\|/)) {
    const words = seg.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const at = words.findIndex((w) => DELETE_VERB.test(w));
    if (at < 0) continue;
    for (const raw of words.slice(at + 1)) {
      const w = raw.replace(/^["']|["']$/g, "");
      if (/^-|^\/[a-z]$/i.test(w) && w !== "/") continue; // switches: -Recurse, -rf, /s /q
      const p = norm(expand(w, env, home)).replace(/\/\*$/, "").replace(/^\*$/, "") || (w.startsWith("/") ? "/" : "");
      if (!p) continue;
      if (p === "/" || /^[a-z]:$/.test(p) || critical.includes(p)) return "删除整个磁盘、用户目录或系统文件夹";
    }
  }
  return null;
}

/** The risk of a command, or null for an ordinary one (build, test, list, edit through a tool…). */
export function commandRisk(command: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): RiskInfo | null {
  const wipe = wipeReason(command, env, home);
  if (wipe) return { risk: "floor", reason: wipe };
  for (const [risk, re, reason] of RULES) if (re.test(command)) return { risk, reason };
  return null;
}
/** Kept for callers that only need the words: why a command is risky, or null. */
export function dangerReason(command: string, _root?: string): string | null {
  return commandRisk(command)?.reason ?? null;
}
/** Whether a command deletes or moves something (an outside folder then still asks in 「自动」). */
export const mutates = (command: string) => /(^|[\s;|&(])(rm|del|erase|rd|rmdir|ri|Remove-Item|mv|move|mi|Move-Item|ren|rni|Rename-Item)(\.exe)?(\s|$)/i.test(command);

/**
 * In the user's words this turn: they asked to push, deploy or publish. Opens 「推送、部署」 in 「自动」 (docs/20),
 * like Claude Code, where explicit intent lifts its soft blocks.
 */
export const asksToShip = (text: string) => /部署|发布|上线|推送|推到|推上|发版|上传|push|deploy|publish|release|upload|ship/i.test(text);

export type Situation = {
  risk?: Risk | null;
  /** The call touches folders outside the workspace that are not allowed yet (a command naming them, or a file tool's path). */
  outside?: boolean;
  /** …and it deletes or moves something. */
  mutatesOutside?: boolean;
  /** The user asked this turn to push / deploy / publish. */
  intent?: boolean;
  /** Web content was read this turn and sending out has not been confirmed since (the 2nd floor). */
  webRead?: boolean;
};

/** What happens to a tool call before any user answer (docs/20 table). */
export function decide(mode: Mode, kind: ToolKind, s: Situation = {}): Decision {
  // Reading an outside folder asks once per folder in 「只读」 and 「询问」; 「自动」 reads it like commands do (docs/30).
  if (kind === "read" || kind === "other") return s.outside && (mode === "read-only" || mode === "ask") ? "ask" : "allow";
  if (mode === "read-only") return "deny";
  if (s.risk === "floor") return "deny";
  // Edits are undoable; outside the workspace they still ask once per folder below 「全权」.
  if (kind === "write") return s.outside && mode !== "full" ? "ask" : "allow";
  const r = s.risk;
  if (mode === "full") return r === "external" && s.webRead ? "ask" : "allow";
  if (mode === "auto") {
    if (r === "system") return "ask";
    if (r === "external") return s.intent && !s.webRead ? "allow" : "ask";
    return s.outside && s.mutatesOutside ? "ask" : "allow";
  }
  return r || s.outside ? "ask" : "allow";
}

const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const under = (p: string, dir: string) => p === dir || p.startsWith(dir + "/");

/**
 * Folders a build reads all the time (JDK, Android SDK, package caches, temp): in auto mode they need no
 * question (docs/16). Writing there is still caught by the dangerous list when it deletes.
 */
export function toolchainDirs(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const h = norm(home);
  const list = [
    env.JAVA_HOME,
    env.ANDROID_HOME,
    env.ANDROID_SDK_ROOT,
    env.TEMP,
    env.TMP,
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Android", "Sdk"),
    // JDKs: Oracle, Temurin, Zulu, Corretto, Liberica.
    ...["Java", "Eclipse Adoptium", "Zulu", "Amazon Corretto", "BellSoft"].map((d) => env.ProgramFiles && path.join(env.ProgramFiles, d)),
    env.ProgramFiles && path.join(env.ProgramFiles, "Android"),
    env.ProgramFiles && path.join(env.ProgramFiles, "nodejs"),
    env.ProgramFiles && path.join(env.ProgramFiles, "Git"),
    ...[".gradle", ".m2", ".npm", ".android", ".cargo", ".rustup", ".nuget", ".pub-cache", "go/pkg"].map((d) => `${h}/${d}`),
    ...(process.platform === "win32" ? [] : ["/usr", "/opt", "/tmp", "/Library/Java"]),
  ];
  return [...new Set(list.filter((x): x is string => !!x).map(norm))];
}

/**
 * The folder a path is remembered by when the user allows it for the session: two levels below the drive
 * (C:/Program Files/Java), or one below home (~/.gradle; three for AppData: ~/AppData/Local/Android).
 */
export function folderOf(p: string, home = os.homedir()): string {
  const n = norm(p);
  const h = norm(home);
  if (under(n, h) && n !== h) {
    const rest = n.slice(h.length + 1).split("/");
    return `${h}/${rest.slice(0, rest[0] === "appdata" ? 3 : 1).join("/")}`;
  }
  const parts = n.split("/");
  const keep = /^[a-z]:$/.test(parts[0]) ? 3 : parts[0] === "" ? 3 : 2;
  return parts.slice(0, keep).join("/") || n;
}

/**
 * The folder to ask about when a file tool's path `abs` (real, absolute) is outside the workspace, or null when it is
 * inside, in `allowed`, or (for reading only) in a toolchain folder (docs/30).
 */
export function outsidePath(abs: string, root: string, allowed: Iterable<string> = [], write = false, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string | null {
  const p = norm(abs);
  if (under(p, norm(root))) return null;
  const free = [...(write ? [] : toolchainDirs(env, home)), ...[...allowed].map(norm)];
  if (free.some((d) => under(p, d))) return null;
  return folderOf(p, home);
}
/** Whether `p` is `dir` or below it (case-insensitive, either slash). */
export const isUnder = (p: string, dir: string) => under(norm(p), norm(dir));

/**
 * Folders outside the workspace that a command names by absolute path (C:\…, /…, ~/…), minus the toolchain
 * folders and those in `allowed`. In auto mode a command with any left is asked once per folder.
 */
export function outsideFolders(command: string, root: string, allowed: Iterable<string> = [], env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  const ws = norm(root);
  const free = [...toolchainDirs(env, home), ...[...allowed].map(norm)];
  const out = new Set<string>();
  // Unix paths need two segments, so Windows switches like `dir /b` are not mistaken for paths.
  const start = String.raw`(?:[A-Za-z]:[\\/]|\/(?!dev\/null)[\w.-]+\/|~[\\/])`;
  // Quoted paths first, whole (C:\Program Files\… has a space); then the rest of the command.
  const quoted = [...command.matchAll(new RegExp(String.raw`(["'])(${start}[^"'\r\n]*)\1`, "g"))].map((m) => m[2]);
  const rest = command.replace(new RegExp(String.raw`(["'])${start}[^"'\r\n]*\1`, "g"), " ");
  const bare = [...rest.matchAll(new RegExp(String.raw`(?:^|[\s"'=(])(${start}[^\s"'|;&)]*)`, "g"))].map((m) => m[1]);
  for (const raw of [...quoted, ...bare]) {
    const p = norm(raw.replace(/^~(?=[\\/])/, home));
    if (under(p, ws) || free.some((d) => under(p, d))) continue;
    out.add(folderOf(p, home));
  }
  return [...out];
}
