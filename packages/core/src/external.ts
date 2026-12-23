/**
 * 对外操作 (docs/20): commands that reached beyond this computer (push, publish, deploy, upload) are listed for the
 * session. They cannot be undone like files; a git push can be pushed back: the remote branches it moved are found by
 * comparing the remote-tracking refs before and after, and 「推回去」 moves each back (only if nobody pushed since).
 */
import { spawnSync } from "node:child_process";

export type PushedRef = { remote: string; branch: string; before: string | null; after: string | null };
export type ExternalOp = { at: number; command: string; reason: string; pushed?: PushedRef[]; reverted?: boolean };

function git(root: string, args: string[]) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true, timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  return { ok: r.status === 0, out: (r.stdout || "").trim(), err: (r.stderr || r.error?.message || "").trim() };
}

/** Remote-tracking refs of the workspace's repository (empty when it is not one). */
export function remoteRefs(root: string): Map<string, string> {
  const r = git(root, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"]);
  const m = new Map<string, string>();
  if (!r.ok) return m;
  for (const line of r.out.split(/\r?\n/)) {
    const [ref, id] = line.split(" ");
    if (ref && id && !ref.endsWith("/HEAD")) m.set(ref, id);
  }
  return m;
}

/** The branches a push moved: refs/remotes/<remote>/<branch> that changed. */
export function pushedRefs(before: Map<string, string>, after: Map<string, string>, remotes: string[]): PushedRef[] {
  const out: PushedRef[] = [];
  for (const ref of new Set([...before.keys(), ...after.keys()])) {
    const b = before.get(ref) ?? null;
    const a = after.get(ref) ?? null;
    if (a === b) continue;
    const rest = ref.slice("refs/remotes/".length);
    const remote = remotes.filter((r) => rest.startsWith(r + "/")).sort((x, y) => y.length - x.length)[0];
    if (remote) out.push({ remote, branch: rest.slice(remote.length + 1), before: b, after: a });
  }
  return out;
}

export function remoteNames(root: string): string[] {
  const r = git(root, ["remote"]);
  return r.ok ? r.out.split(/\r?\n/).filter(Boolean) : [];
}

/** Pushes each moved branch back to where it was (a new branch is deleted). Refused by the remote if it moved again. */
export function revertPush(root: string, refs: PushedRef[]): string {
  const lines: string[] = [];
  for (const p of refs) {
    const dst = `refs/heads/${p.branch}`;
    const lease = `--force-with-lease=${dst}:${p.after ?? ""}`;
    const spec = p.before ? `${p.before}:${dst}` : `:${dst}`;
    const r = git(root, ["push", lease, p.remote, spec]);
    lines.push(r.ok ? `${p.remote}/${p.branch} 已${p.before ? `推回 ${p.before.slice(0, 7)}` : "删除"}` : `${p.remote}/${p.branch} 推回失败：${r.err.split("\n").pop()}`);
  }
  return lines.join("\n");
}
