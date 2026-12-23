/**
 * Coding sessions and office tasks are kept only on this computer (docs/00 decision), encrypted with
 * a random key held in the OS credential store: ~/.tokenly/sessions/<id>.enc (coding) and
 * ~/.tokenly/office/<id>.enc (office). Old ones are deleted after RETAIN_DAYS.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Item } from "./api.ts";
import { osVault, type Vault } from "./auth.ts";
import { STUDIO_HOME } from "./context.ts";
import type { Usage } from "./models.ts";
import type { ExternalOp } from "./external.ts";

export const RETAIN_DAYS = 90;
export type SessionData = {
  id: string;
  title: string;
  root: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  items: Item[];
  usage: Usage;
  costUsd: number;
  /** Office tasks: where the deliverables went and which they are. */
  outDir?: string | null;
  outputs?: { name: string; path: string }[];
  /** Office tasks (docs/18): web search, changing the folder, the model that reads pictures; and the folder changes made (for undo). */
  office?: { web?: boolean; organize?: boolean; vision?: string; changes?: { stamp: string; ops: { op: string; from?: string; to: string; backup?: string }[]; undone?: boolean }[] };
  /** 对外操作 of a coding session (docs/20): pushes, deploys, uploads; a push can be pushed back. */
  external?: ExternalOp[];
};
/** Which history: coding sessions or office tasks. */
export type SessionKind = "sessions" | "office";
export type SessionSummary = Omit<SessionData, "items">;

const dir = (kind: SessionKind = "sessions") => path.join(STUDIO_HOME(), kind);

function key(v: Vault) {
  let k = v.get("session-key");
  if (!k) {
    k = crypto.randomBytes(32).toString("base64");
    v.set("session-key", k);
  }
  return Buffer.from(k, "base64");
}
function seal(data: string, k: Buffer) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", k, iv);
  const body = Buffer.concat([c.update(data, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function open(buf: Buffer, k: Buffer) {
  const c = crypto.createDecipheriv("aes-256-gcm", k, buf.subarray(0, 12));
  c.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([c.update(buf.subarray(28)), c.final()]).toString("utf8");
}

export const newSessionId = () => `${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${crypto.randomBytes(4).toString("hex")}`;

export function saveSession(s: SessionData, v: Vault = osVault, kind: SessionKind = "sessions") {
  fs.mkdirSync(dir(kind), { recursive: true });
  const f = path.join(dir(kind), `${s.id}.enc`);
  fs.writeFileSync(f + ".tmp", seal(JSON.stringify(s), key(v)));
  fs.renameSync(f + ".tmp", f);
}

export function loadSession(id: string, v: Vault = osVault, kind: SessionKind = "sessions"): SessionData | null {
  if (!/^[\w-]+$/.test(id)) return null;
  try {
    return JSON.parse(open(fs.readFileSync(path.join(dir(kind), `${id}.enc`)), key(v)));
  } catch {
    return null;
  }
}

/** Newest first; also removes sessions untouched for RETAIN_DAYS. */
export function listSessions(v: Vault = osVault, kind: SessionKind = "sessions"): SessionSummary[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir(kind)).filter((n) => n.endsWith(".enc"));
  } catch {
    return [];
  }
  const out: SessionSummary[] = [];
  for (const n of names) {
    const f = path.join(dir(kind), n);
    if (Date.now() - fs.statSync(f).mtimeMs > RETAIN_DAYS * 86400e3) {
      fs.rmSync(f, { force: true });
      continue;
    }
    const s = loadSession(n.slice(0, -4), v, kind);
    if (s) {
      const { items: _items, ...rest } = s;
      out.push(rest);
    }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function deleteSession(id: string, kind: SessionKind = "sessions") {
  if (/^[\w-]+$/.test(id)) fs.rmSync(path.join(dir(kind), `${id}.enc`), { force: true });
}
