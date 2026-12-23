/**
 * Exporting creations for use elsewhere (docs/15 §C): pictures carry their prompt and settings inside the PNG
 * (iTXt chunks: "parameters" in the A1111 / Civitai style that many tools show, and "tokenly" as JSON), and a
 * batch export adds manifest.json, so 剪映 / PS / ComfyUI users keep track of what made each file.
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Creation } from "./creations.ts";

/** What made a creation, as plain data (no paths, no keys). */
export function creationMeta(c: Creation) {
  return {
    app: "Tokenly Studio",
    kind: c.kind,
    prompt: c.prompt,
    model: c.model,
    modelName: c.modelName,
    source: c.source,
    aspect: c.aspect,
    ...(c.resolution ? { resolution: c.resolution } : {}),
    ...(c.seconds ? { seconds: c.seconds } : {}),
    ...(c.audio !== undefined ? { audio: c.audio } : {}),
    createdAt: new Date(c.createdAt).toISOString(),
    ...(c.costUsd !== undefined ? { costUsd: c.costUsd } : {}),
  };
}

/** The A1111-style text: the prompt, then one settings line. */
export function parametersText(c: Creation): string {
  const s = [`Model: ${c.modelName || c.model}`, `Aspect: ${c.aspect}`, c.resolution && `Resolution: ${c.resolution}`, c.seconds && `Seconds: ${c.seconds}`, "Generator: Tokenly Studio"].filter(Boolean).join(", ");
  return `${c.prompt}\n${s}`;
}

// ── PNG text chunks ──────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const isPng = (b: Buffer) => b.length > 8 && b.subarray(0, 8).equals(PNG_SIG);

/** The PNG with UTF-8 text entries (iTXt) added before IEND; earlier entries with the same keys are dropped. */
export function pngWithText(png: Buffer, entries: Record<string, string>): Buffer {
  if (!isPng(png)) return png;
  const keep: Buffer[] = [PNG_SIG];
  let off = 8;
  let end: Buffer | null = null;
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString("latin1", off + 4, off + 8);
    const whole = png.subarray(off, off + 12 + len);
    off += 12 + len;
    if (type === "IEND") {
      end = whole;
      break;
    }
    if (type === "iTXt" || type === "tEXt" || type === "zTXt") {
      const data = whole.subarray(8, 8 + len);
      const key = data.toString("latin1", 0, Math.max(0, data.indexOf(0)));
      if (key in entries) continue;
    }
    keep.push(whole);
  }
  if (!end) return png; // not a complete PNG: leave it alone
  for (const [k, v] of Object.entries(entries)) {
    // keyword \0 compression-flag(1) method(0) language \0 translated \0 text(deflated UTF-8)
    keep.push(chunk("iTXt", Buffer.concat([Buffer.from(k, "latin1"), Buffer.from([0, 1, 0, 0, 0]), zlib.deflateSync(Buffer.from(v, "utf8"))])));
  }
  keep.push(end);
  return Buffer.concat(keep);
}

/** Reads the iTXt / tEXt entries back (tests, and to show what a file carries). */
export function pngText(png: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isPng(png)) return out;
  let off = 8;
  while (off + 12 <= png.length) {
    const len = png.readUInt32BE(off);
    const type = png.toString("latin1", off + 4, off + 8);
    const data = png.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === "tEXt") {
      const z = data.indexOf(0);
      out[data.toString("latin1", 0, z)] = data.toString("latin1", z + 1);
    } else if (type === "iTXt") {
      const z = data.indexOf(0);
      const key = data.toString("latin1", 0, z);
      const compressed = data[z + 1] === 1;
      let p = z + 3;
      p = data.indexOf(0, p) + 1; // language
      p = data.indexOf(0, p) + 1; // translated keyword
      const text = data.subarray(p);
      out[key] = (compressed ? zlib.inflateSync(text) : text).toString("utf8");
    } else if (type === "IEND") break;
  }
  return out;
}

/** A creation's file as it should leave the app: PNGs carry their settings. */
export function fileForExport(c: Creation, file: string): Buffer {
  const b = fs.readFileSync(file);
  return isPng(b) ? pngWithText(b, { parameters: parametersText(c), tokenly: JSON.stringify(creationMeta(c)) }) : b;
}

const safeName = (s: string) =>
  s
    .replace(/[\\/:*?"<>|\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24) || "作品";

/**
 * Copies finished creations into a new folder under `dir` («Tokenly创作-时间»): 01-提示词.png …, PNGs with
 * their settings inside, and manifest.json listing every file with what made it. Returns the folder.
 */
export function exportCreations(list: Creation[], dir: string, now = new Date()): { folder: string; files: number } {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
  let folder = path.join(dir, `Tokenly创作-${stamp}`);
  for (let k = 2; fs.existsSync(folder); k++) folder = path.join(dir, `Tokenly创作-${stamp}-${k}`);
  fs.mkdirSync(folder, { recursive: true });
  const manifest: { file: string; [k: string]: unknown }[] = [];
  let n = 0;
  for (const c of list) {
    if (c.status !== "done") continue;
    c.files.forEach((f, i) => {
      if (!fs.existsSync(f)) return;
      n++;
      const name = `${String(n).padStart(2, "0")}-${safeName(c.prompt)}${c.files.length > 1 ? `-${i + 1}` : ""}${path.extname(f)}`;
      fs.writeFileSync(path.join(folder, name), fileForExport(c, f));
      manifest.push({ file: name, ...creationMeta(c) });
    });
  }
  fs.writeFileSync(path.join(folder, "manifest.json"), JSON.stringify({ app: "Tokenly Studio", exportedAt: now.toISOString(), items: manifest }, null, 2));
  return { folder, files: n };
}
