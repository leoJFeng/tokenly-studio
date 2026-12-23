/**
 * 「创作」's history (docs/13): pictures and videos made on this computer, in ~/.tokenly/creations/
 * (index.json + files/). Nothing is uploaded. A video still being made keeps its provider task id here,
 * so it can be looked at again after Studio restarts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { STUDIO_HOME } from "./context.ts";
import { extOf, type Aspect, type MediaFile, type MediaKind } from "./media.ts";

export type Creation = {
  id: string;
  kind: MediaKind;
  createdAt: number;
  prompt: string;
  /** Model id as picked: Tokenly's id, or "<providerId>::<model>". */
  model: string;
  modelName: string;
  /** Who made (and bills) it: "Tokenly" or the provider's name. */
  source: string;
  aspect: Aspect;
  /** 「P图」: the picture in `inputs` changed as `prompt` says (docs/29). */
  edit?: boolean;
  /** Video options as sent. */
  resolution?: string;
  seconds?: number;
  audio?: boolean;
  /** Pictures given as references / the first frame (paths in files/). */
  inputs?: string[];
  status: "running" | "done" | "failed";
  files: string[];
  /** Tokenly's charge in USD; `providerCost`: what the provider reported, in its unit. */
  costUsd?: number;
  providerCost?: number;
  error?: string;
  /** A video being made: the provider task to look at. */
  remoteId?: string;
  updatedAt?: number;
};

export const creationsDir = () => path.join(STUDIO_HOME(), "creations");
const filesDir = () => path.join(creationsDir(), "files");
const indexFile = () => path.join(creationsDir(), "index.json");
const MAX = 2000;

export function listCreations(): Creation[] {
  try {
    const j = JSON.parse(fs.readFileSync(indexFile(), "utf8"));
    return Array.isArray(j) ? j.filter((c) => c && typeof c.id === "string") : [];
  } catch {
    return [];
  }
}
function write(list: Creation[]) {
  fs.mkdirSync(creationsDir(), { recursive: true });
  fs.writeFileSync(indexFile() + ".tmp", JSON.stringify(list.slice(0, MAX), null, 1));
  fs.renameSync(indexFile() + ".tmp", indexFile());
}

export const newCreationId = () => Date.now().toString(36) + crypto.randomBytes(3).toString("hex");

/** Adds or replaces one, newest first. */
export function saveCreation(c: Creation): Creation {
  const list = listCreations().filter((x) => x.id !== c.id);
  const saved = { ...c, updatedAt: Date.now() };
  write([saved, ...list].sort((a, b) => b.createdAt - a.createdAt));
  return saved;
}

/** Stores generated (or given) files under files/; returns their paths. */
export function storeFiles(id: string, files: MediaFile[], tag = ""): string[] {
  fs.mkdirSync(filesDir(), { recursive: true });
  return files.map((f, i) => {
    const p = path.join(filesDir(), `${id}${tag}-${i + 1}.${extOf(f.mime)}`);
    fs.writeFileSync(p, f.data);
    return p;
  });
}

/** Deletes the record and its files. */
export function deleteCreation(id: string) {
  const list = listCreations();
  const c = list.find((x) => x.id === id);
  if (!c) return;
  for (const f of [...c.files, ...(c.inputs ?? [])]) if (path.dirname(f) === filesDir()) fs.rmSync(f, { force: true });
  write(list.filter((x) => x.id !== id));
}
