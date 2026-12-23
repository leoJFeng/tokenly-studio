/**
 * Undo for the session (docs/02 §4.3, docs/20). A tool that changes a file keeps its previous content (or "did not
 * exist") in memory; a command keeps a snapshot of the workspace taken before it ran (snapshot.ts). Undo one step at a
 * time, newest first, or everything.
 */
import fs from "node:fs";
import path from "node:path";
import type { Snapshots } from "./snapshot.ts";

type Saved = { file: string; before: Buffer | null };
type FileStep = { id: number; label: string; files: Saved[] };
type TreeStep = { id: number; label: string; tree: string; files: string[] };
export type Step = FileStep | TreeStep;
const isTree = (s: Step): s is TreeStep => "tree" in s;

export class Checkpoints {
  private steps: Step[] = [];
  private next = 1;
  /** Snapshots of the workspace for commands; absent = commands are not undoable (tests, no git). */
  snapshots?: Snapshots;

  /** Records the current state of `files` (absolute paths) as one undoable step. */
  record(label: string, files: string[]) {
    const step: FileStep = { id: this.next++, label, files: files.map((file) => ({ file, before: fs.existsSync(file) ? fs.readFileSync(file) : null })) };
    this.steps.push(step);
    return step.id;
  }

  /**
   * Before a command: saves the workspace. Call `after` once it has run: the step is kept only when it changed files.
   * Returns null when no snapshot could be taken (the reason is in snapshots.lastError).
   */
  beforeCommand(label: string): { after(): string[] } | null {
    const s = this.snapshots;
    const tree = s?.save();
    if (!s || !tree) return null;
    return {
      after: () => {
        const now = s.save();
        if (!now) return [];
        const files = s.changed(tree, now);
        if (files.length) this.steps.push({ id: this.next++, label, tree, files: files.map((f) => path.join(s.root, f)) });
        return files;
      },
    };
  }

  list(): { id: number; label: string; files: string[] }[] {
    return this.steps.map((s) => ({ id: s.id, label: s.label, files: isTree(s) ? s.files : s.files.map((f) => f.file) }));
  }

  private undo(s: Step): string[] {
    if (!isTree(s)) {
      restore(s.files);
      return s.files.map((f) => f.file);
    }
    const snap = this.snapshots;
    if (!snap) throw new Error("快照不可用");
    return snap.restore(s.tree).map((f) => path.join(snap.root, f));
  }

  /** Restores the files of the last step; returns its label, or null if there is nothing to undo. */
  undoLast(): string | null {
    const s = this.steps.pop();
    if (!s) return null;
    this.undo(s);
    return s.label;
  }

  /** Undoes every step, newest first; returns how many files it touched. */
  undoAll(): number {
    const touched = new Set<string>();
    while (this.steps.length) for (const f of this.undo(this.steps.pop()!)) touched.add(f);
    return touched.size;
  }
}

function restore(files: Saved[]) {
  for (const f of files) {
    if (f.before === null) fs.rmSync(f.file, { force: true });
    else {
      fs.mkdirSync(path.dirname(f.file), { recursive: true });
      fs.writeFileSync(f.file, f.before);
    }
  }
}
