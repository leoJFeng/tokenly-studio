/**
 * Changes to the user's folder for organize_files (docs/18): checked in full before anything changes, carried out
 * only after the user approves the list, replaced originals backed up first, never a delete, and every list undoable.
 * No Electron here, so it is tested with plain Node (test/office-files.test.ts).
 */
import fs from "node:fs";
import path from "node:path";

export type FileOp = { op: "mkdir" | "move" | "copy" | "save" | "replace"; from?: string; to: string };
export type Planned = { op: FileOp["op"]; rel: string; fromRel?: string; out?: string; desc: string };
export type Change = { op: string; from?: string; to: string; backup?: string };

/** A path the model gave → relative to the folder. Never outside it, never into the output folder or hidden files. */
export function folderRel(folder: string, p: string | undefined, outputDir: string): string {
  let s = String(p ?? "").replace(/\\/g, "/").trim();
  const top = path.basename(folder);
  s = s.replace(/^\/work\/in\//, "");
  if (s.startsWith(`${top}/`)) s = s.slice(top.length + 1);
  s = s.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!s) throw new Error("路径为空");
  const rel = path.relative(path.resolve(folder), path.resolve(folder, s));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`路径在文件夹之外：${p}`);
  const parts = rel.split(path.sep);
  if (parts[0] === outputDir) throw new Error(`不能改「${outputDir}」里的文件：${p}`);
  if (parts.some((x) => x.startsWith("."))) throw new Error(`不能改隐藏文件：${p}`);
  return parts.join("/");
}

const isDir = (p: string) => fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

/** Checks every operation before anything changes; returns the plan, or the problems (then nothing is done). */
export function planChanges(folder: string, ops: FileOp[], outFiles: Set<string>, outputDir: string): { plan: Planned[]; problems: string[] } {
  const plan: Planned[] = [];
  const problems: string[] = [];
  const made = new Set<string>(); // paths earlier operations in the list create
  const gone = new Set<string>(); // paths earlier moves free
  const exists = (rel: string) => !gone.has(rel) && (made.has(rel) || fs.existsSync(path.join(folder, rel)));
  for (const [i, o] of ops.entries()) {
    try {
      const rel = folderRel(folder, o.to, outputDir);
      if (o.op === "mkdir") {
        if (exists(rel) && !made.has(rel) && !isDir(path.join(folder, rel))) throw new Error(`已有同名文件：${rel}`);
        plan.push({ op: o.op, rel, desc: `新建文件夹 ${rel}` });
      } else if (o.op === "move" || o.op === "copy") {
        const fromRel = folderRel(folder, o.from, outputDir);
        if (!exists(fromRel)) throw new Error(`找不到 ${fromRel}`);
        if (exists(rel)) throw new Error(`目标已存在：${rel}（不会覆盖）`);
        if (o.op === "copy" && isDir(path.join(folder, fromRel))) throw new Error(`只能复制文件：${fromRel}`);
        const verb = o.op === "copy" ? "复制" : path.posix.dirname(fromRel) === path.posix.dirname(rel) ? "重命名" : "移动";
        plan.push({ op: o.op, rel, fromRel, desc: `${verb} ${fromRel} → ${rel}` });
        if (o.op === "move") gone.add(fromRel);
      } else if (o.op === "save" || o.op === "replace") {
        const out = `/work/out/${String(o.from ?? "").replace(/^\/work\/out\//, "")}`;
        if (!outFiles.has(out)) throw new Error(`没有这个生成的文件：${o.from}`);
        if (o.op === "save" && exists(rel)) throw new Error(`目标已存在：${rel}（要更新已有文件请用 replace）`);
        if (o.op === "replace" && (!exists(rel) || isDir(path.join(folder, rel)))) throw new Error(`要替换的文件不存在：${rel}`);
        plan.push({ op: o.op, rel, out, desc: o.op === "save" ? `保存新文件 ${rel}` : `用新版本替换 ${rel}（原文件先备份）` });
      } else throw new Error(`不支持的操作 ${String(o.op)}`);
      made.add(rel);
      gone.delete(rel);
      for (let d = path.posix.dirname(rel); d !== "."; d = path.posix.dirname(d)) made.add(d);
    } catch (e) {
      problems.push(`第 ${i + 1} 项：${(e as Error).message}`);
    }
  }
  return { plan, problems };
}

/** Carries out an approved plan; stops at the first failure. Replaced originals are copied to backupRoot first. */
export function applyChanges(folder: string, plan: Planned[], outBytes: Record<string, Uint8Array>, backupRoot: string): { done: Change[]; error?: string } {
  const done: Change[] = [];
  try {
    for (const p of plan) {
      const to = path.join(folder, p.rel);
      fs.mkdirSync(p.op === "mkdir" ? to : path.dirname(to), { recursive: true });
      if (p.op === "mkdir") done.push({ op: "mkdir", to: p.rel });
      else if (p.op === "move") {
        if (fs.existsSync(to)) throw new Error(`目标已存在：${p.rel}`);
        fs.renameSync(path.join(folder, p.fromRel!), to);
        done.push({ op: "move", from: p.fromRel, to: p.rel });
      } else if (p.op === "copy") {
        fs.copyFileSync(path.join(folder, p.fromRel!), to, fs.constants.COPYFILE_EXCL);
        done.push({ op: "copy", from: p.fromRel, to: p.rel });
      } else if (p.op === "save") {
        fs.writeFileSync(to, Buffer.from(outBytes[p.out!]), { flag: "wx" });
        done.push({ op: "save", to: p.rel });
      } else if (p.op === "replace") {
        const backup = path.join(backupRoot, p.rel);
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        fs.copyFileSync(to, backup);
        fs.writeFileSync(to + ".part", Buffer.from(outBytes[p.out!]));
        fs.renameSync(to + ".part", to);
        done.push({ op: "replace", to: p.rel, backup: path.relative(folder, backup).split(path.sep).join("/") });
      }
    }
    return { done };
  } catch (e) {
    return { done, error: (e as Error).message };
  }
}

/** Undoes one recorded list, newest first. Files it had added are moved to asideRoot, never deleted. */
export function undoChanges(folder: string, changes: Change[], asideRoot: string): string[] {
  const report: string[] = [];
  const aside = (rel: string) => {
    const dest = path.join(asideRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(path.join(folder, rel), dest);
  };
  for (const c of [...changes].reverse()) {
    const to = path.join(folder, c.to);
    try {
      if (c.op === "move") {
        const from = path.join(folder, c.from!);
        if (!fs.existsSync(to)) throw new Error(`${c.to} 已不在`);
        if (fs.existsSync(from)) throw new Error(`${c.from} 已有同名文件`);
        fs.mkdirSync(path.dirname(from), { recursive: true });
        fs.renameSync(to, from);
        report.push(`已移回 ${c.from}`);
      } else if (c.op === "copy" || c.op === "save") {
        if (fs.existsSync(to)) aside(c.to);
        report.push(`已移走 ${c.to}`);
      } else if (c.op === "mkdir") {
        if (fs.existsSync(to) && !fs.readdirSync(to).length) {
          fs.rmdirSync(to);
          report.push(`已删除空文件夹 ${c.to}`);
        } else report.push(`保留了文件夹 ${c.to}（里面还有文件）`);
      } else if (c.op === "replace") {
        const backup = path.join(folder, c.backup!);
        if (!fs.existsSync(backup)) throw new Error(`备份不见了：${c.backup}`);
        if (fs.existsSync(to)) aside(c.to);
        fs.copyFileSync(backup, to);
        report.push(`已恢复 ${c.to}`);
      }
    } catch (e) {
      report.push(`没能撤销「${c.op} ${c.to}」：${(e as Error).message}`);
    }
  }
  return report;
}
