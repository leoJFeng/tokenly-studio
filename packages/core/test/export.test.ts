// Exporting creations (docs/15 §C): settings inside PNGs, manifest.json, unfinished ones left out. No spend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-exp-"));
process.env.TOKENLY_HOME = home;
const { exportCreations, fileForExport, pngText, pngWithText, saveCreation, storeFiles, newCreationId } = await import("../src/index.ts");
type Creation = import("../src/creations.ts").Creation;

/** A 2x2 PNG built by hand (with a tEXt chunk to be replaced). */
function png(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ch = (t: string, d: Buffer) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length);
    const body = Buffer.concat([Buffer.from(t), d]);
    let c = 0xffffffff;
    for (const b of body) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE((c ^ 0xffffffff) >>> 0);
    return Buffer.concat([l, body, crc]);
  };
  const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  const raw = Buffer.alloc(2 * (1 + 6));
  return Buffer.concat([sig, ch("IHDR", ihdr), ch("tEXt", Buffer.from("parameters\0old")), ch("IDAT", zlib.deflateSync(raw)), ch("IEND", Buffer.alloc(0))]);
}

test("PNG text: UTF-8 entries are added, old ones with the same key replaced, the image kept", () => {
  const out = pngWithText(png(), { parameters: "橘猫在月球\nModel: X", tokenly: '{"a":1}' });
  const t = pngText(out);
  assert.equal(t.parameters, "橘猫在月球\nModel: X");
  assert.equal(t.tokenly, '{"a":1}');
  assert.ok(out.includes(Buffer.from("IDAT")));
  assert.equal(pngWithText(Buffer.from("not a png"), { a: "b" }).toString(), "not a png");
});

test("export: numbered files, settings inside the PNG, manifest, only finished creations", () => {
  const id = newCreationId();
  const files = storeFiles(id, [{ data: png(), mime: "image/png" }]);
  const done: Creation = { id, kind: "image", createdAt: Date.UTC(2026, 11, 7, 8), prompt: "一只戴头盔的橘猫/月球", model: "gpt-image-2.5-sunburst", modelName: "GPT Image 2.5 Sunburst", source: "tokenly", aspect: "16:9", status: "done", files, costUsd: 0.0134 };
  const running: Creation = { ...done, id: newCreationId(), status: "running", files: [] };
  saveCreation(done);
  saveCreation(running);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tks-out-"));
  const r = exportCreations([done, running], dir, new Date(2026, 11, 7, 16, 5, 9));
  assert.equal(r.files, 1);
  assert.equal(path.basename(r.folder), "Tokenly创作-20261207-160509");
  const names = fs.readdirSync(r.folder).sort();
  assert.deepEqual(names, ["01-一只戴头盔的橘猫 月球.png", "manifest.json"]);
  const t = pngText(fs.readFileSync(path.join(r.folder, names[0])));
  assert.match(t.parameters, /^一只戴头盔的橘猫\/月球\nModel: GPT Image 2.5 Sunburst, Aspect: 16:9/);
  assert.equal(JSON.parse(t.tokenly).model, "gpt-image-2.5-sunburst");
  const m = JSON.parse(fs.readFileSync(path.join(r.folder, "manifest.json"), "utf8"));
  assert.equal(m.items[0].file, names[0]);
  assert.equal(m.items[0].costUsd, 0.0134);
  assert.ok(!JSON.stringify(m).includes(home), "no local paths in the manifest");
  // a second export at the same second gets its own folder
  assert.notEqual(exportCreations([done], dir, new Date(2026, 11, 7, 16, 5, 9)).folder, r.folder);
  // save-as of a non-PNG is a plain copy
  const v = storeFiles(newCreationId(), [{ data: Buffer.from("\0\0\0\x18ftypisom"), mime: "video/mp4" }]);
  assert.equal(fileForExport({ ...done, kind: "video", files: v }, v[0]).toString("latin1"), "\0\0\0\x18ftypisom");
  fs.writeFileSync(path.join(os.tmpdir(), "tks-export-sample.png"), fs.readFileSync(path.join(r.folder, names[0])));
});
