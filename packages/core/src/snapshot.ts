/**
 * Undo for what commands change (docs/20): before a command runs, the workspace is saved into a shadow git repository
 * of Studio's own (~/.tokenly/snapshots/<session>), never the project's .git. Files the project's .gitignore leaves out,
 * dependency folders and very large files are not saved. Restoring puts the saved files back and removes files the
 * command created. Needs git; without it commands are simply not undoable.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Never saved: dependency and build caches (rebuilt by the project's tools). */
const EXCLUDE = ["node_modules/", ".venv/", "venv/", "__pycache__/", ".gradle/", ".next/", ".nuxt/", ".turbo/", ".cache/", "target/", "obj/", ".vs/", ".idea/", "*.tmp"];
/** Files larger than this are left out; a workspace whose new files pass TOTAL_LIMIT is not saved. */
export const FILE_LIMIT = 50 * 1024 * 1024;
export const TOTAL_LIMIT = 1024 * 1024 * 1024;
const TIMEOUT_MS = 60_000;

let gitOk: boolean | undefined;
export function hasGit() {
  if (gitOk === undefined) gitOk = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;
  return gitOk;
}

export class Snapshots {
  private ready = false;
  /** Why the last save failed (shown once in the command's result). */
  lastError = "";
  readonly root: string;
  readonly dir: string;
  constructor(root: string, dir: string) {
    this.root = root;
    this.dir = dir;
  }

  private git(args: string[], input?: string) {
    const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "core.safecrlf=false", "-c", "core.quotepath=false", `--git-dir=${this.dir}`, `--work-tree=${this.root}`, ...args], {
      cwd: this.root,
      encoding: "utf8",
      input,
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      timeout: TIMEOUT_MS,
      env: { ...process.env, GIT_INDEX_FILE: path.join(this.dir, "index"), GIT_TERMINAL_PROMPT: "0" },
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} 失败`).trim().split("\n")[0]);
    return r.stdout;
  }

  private init() {
    if (this.ready) return;
    if (!fs.existsSync(path.join(this.dir, "HEAD"))) {
      fs.mkdirSync(this.dir, { recursive: true });
      const r = spawnSync("git", ["init", "--quiet", "--bare", this.dir], { windowsHide: true, encoding: "utf8" });
      if (r.status !== 0) throw new Error((r.stderr || "git init 失败").trim());
      // A bare repository has no work tree of its own: it is given one per call.
      this.git(["config", "core.bare", "false"]);
      this.git(["config", "gc.auto", "0"]);
    }
    fs.mkdirSync(path.join(this.dir, "info"), { recursive: true });
    fs.writeFileSync(path.join(this.dir, "info", "exclude"), EXCLUDE.join("\n") + "\n");
    this.ready = true;
  }

  /** Large new files go to the exclude list; false = too much to save. */
  private guard() {
    const fresh = this.git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
    let total = 0;
    const big: string[] = [];
    for (const f of fresh) {
      let size = 0;
      try {
        size = fs.statSync(path.join(this.root, f)).size;
      } catch {}
      if (size > FILE_LIMIT) big.push("/" + f.replace(/([*?[\]\\!#])/g, "\\$1"));
      else total += size;
    }
    if (big.length) fs.appendFileSync(path.join(this.dir, "info", "exclude"), big.join("\n") + "\n");
    return total <= TOTAL_LIMIT;
  }

  /** Saves the workspace; returns the saved tree's id, or null (no git, too large, failed: see lastError). */
  save(): string | null {
    this.lastError = "";
    if (!hasGit()) {
      this.lastError = "没有安装 git";
      return null;
    }
    try {
      this.init();
      if (!this.guard()) {
        this.lastError = "项目新增文件超过 1 GB";
        return null;
      }
      this.git(["add", "--all", "--", "."]);
      const now = new Date();
      fs.utimesSync(this.dir, now, now); // keeps the folder from being pruned while the session lives
      return this.git(["write-tree"]).trim();
    } catch (e) {
      this.lastError = (e as Error).message;
      return null;
    }
  }

  /** Files that differ between two saved trees. */
  changed(from: string, to: string): string[] {
    if (from === to) return [];
    return this.git(["diff-tree", "-r", "--name-only", "--no-renames", "-z", from, to]).split("\0").filter(Boolean);
  }

  /** Puts the workspace back to `tree`; returns the files it changed (relative paths). */
  restore(tree: string): string[] {
    const now = this.save();
    if (!now) throw new Error(`无法读取当前文件（${this.lastError}）`);
    const out = this.git(["diff-tree", "-r", "--name-status", "--no-renames", "-z", tree, now]).split("\0").filter(Boolean);
    const added: string[] = [];
    const back: string[] = [];
    for (let i = 0; i + 1 < out.length; i += 2) (out[i] === "A" ? added : back).push(out[i + 1]);
    for (const f of added) fs.rmSync(path.join(this.root, f), { force: true });
    if (back.length) {
      this.git(["read-tree", tree]);
      this.git(["checkout-index", "--force", "--stdin", "-z"], back.join("\0") + "\0");
    }
    this.git(["read-tree", tree]);
    // Folders left empty by removing created files.
    for (const f of added) {
      let d = path.dirname(path.join(this.root, f));
      while (d.length > this.root.length && fs.existsSync(d) && fs.readdirSync(d).length === 0) {
        fs.rmdirSync(d);
        d = path.dirname(d);
      }
    }
    return [...added, ...back];
  }
}

/** Snapshot folders older than this are removed when a session starts (their undo steps are gone anyway). */
export function pruneSnapshots(root: string, maxAgeMs = 3 * 24 * 3600_000) {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const n of names) {
    const p = path.join(root, n);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs > maxAgeMs) fs.rmSync(p, { recursive: true, force: true });
    } catch {}
  }
}
