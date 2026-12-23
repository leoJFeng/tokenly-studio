// organize_files (docs/18): checked before anything changes, originals backed up, nothing deleted, undoable.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyChanges, folderRel, planChanges, undoChanges } from "../src/main/office-files.ts";

const OUT = "Tokenly 输出";
function folder() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tk-org-"));
  const f = path.join(root, "资料");
  fs.mkdirSync(path.join(f, "旧"), { recursive: true });
  fs.writeFileSync(path.join(f, "a.xlsx"), "原始A");
  fs.writeFileSync(path.join(f, "b.pdf"), "B");
  fs.writeFileSync(path.join(f, "旧", "c.docx"), "C");
  return f;
}
const read = (f: string, rel: string) => fs.readFileSync(path.join(f, rel), "utf8");

test("paths: relative to the folder, never outside it, never into the output folder or hidden files", () => {
  const f = folder();
  assert.equal(folderRel(f, "/work/in/资料/旧/c.docx", OUT), "旧/c.docx");
  assert.equal(folderRel(f, "资料/a.xlsx", OUT), "a.xlsx");
  assert.equal(folderRel(f, "表格\\a.xlsx", OUT), "表格/a.xlsx");
  assert.throws(() => folderRel(f, "../外面.txt", OUT), /文件夹之外/);
  assert.throws(() => folderRel(f, "旧/../../x", OUT), /文件夹之外/);
  assert.throws(() => folderRel(f, `${OUT}/x`, OUT), /不能改/);
  assert.throws(() => folderRel(f, ".git/config", OUT), /隐藏/);
  assert.throws(() => folderRel(f, "", OUT), /为空/);
});

test("a list with any problem changes nothing", () => {
  const f = folder();
  const { plan, problems } = planChanges(
    f,
    [
      { op: "mkdir", to: "表格" },
      { op: "move", from: "a.xlsx", to: "表格/a.xlsx" },
      { op: "move", from: "b.pdf", to: "旧/c.docx" }, // target exists
      { op: "copy", from: "没有.txt", to: "x.txt" },
      { op: "replace", from: "新.xlsx", to: "a.xlsx" }, // not made
    ],
    new Set(),
    OUT,
  );
  assert.equal(plan.length, 2);
  assert.deepEqual(problems.map((p) => p.slice(0, 5)), ["第 3 项", "第 4 项", "第 5 项"]);
  assert.match(problems[0], /目标已存在/);
  assert.ok(fs.existsSync(path.join(f, "a.xlsx")), "nothing moved");
});

test("sort, rename, save and replace; then undo puts everything back", () => {
  const f = folder();
  const out = { "/work/out/a.xlsx": new TextEncoder().encode("更新A"), "/work/out/汇总.xlsx": new TextEncoder().encode("汇总") };
  const ops = [
    { op: "mkdir" as const, to: "表格" },
    { op: "replace" as const, from: "a.xlsx", to: "a.xlsx" },
    { op: "move" as const, from: "a.xlsx", to: "表格/2026-a.xlsx" },
    { op: "move" as const, from: "b.pdf", to: "b-已签.pdf" },
    { op: "copy" as const, from: "旧/c.docx", to: "表格/c.docx" },
    { op: "save" as const, from: "汇总.xlsx", to: "表格/汇总.xlsx" },
  ];
  const { plan, problems } = planChanges(f, ops, new Set(Object.keys(out)), OUT);
  assert.deepEqual(problems, []);
  assert.deepEqual(plan.map((p) => p.desc), ["新建文件夹 表格", "用新版本替换 a.xlsx（原文件先备份）", "移动 a.xlsx → 表格/2026-a.xlsx", "重命名 b.pdf → b-已签.pdf", "复制 旧/c.docx → 表格/c.docx", "保存新文件 表格/汇总.xlsx"]);
  const backup = path.join(f, OUT, "备份", "t1");
  const { done, error } = applyChanges(f, plan, out, backup);
  assert.equal(error, undefined);
  assert.equal(done.length, 6);
  assert.equal(read(f, "表格/2026-a.xlsx"), "更新A");
  assert.equal(fs.readFileSync(path.join(backup, "a.xlsx"), "utf8"), "原始A", "original backed up");
  assert.equal(read(f, "表格/汇总.xlsx"), "汇总");
  assert.ok(!fs.existsSync(path.join(f, "b.pdf")));

  const report = undoChanges(f, done, path.join(backup, "撤销时移走的文件"));
  assert.ok(!report.some((r) => r.startsWith("没能")), report.join("\n"));
  assert.equal(read(f, "a.xlsx"), "原始A", "original restored");
  assert.equal(read(f, "b.pdf"), "B");
  assert.equal(read(f, "旧/c.docx"), "C");
  assert.ok(!fs.existsSync(path.join(f, "表格")), "the new folder is gone once empty");
  assert.equal(fs.readFileSync(path.join(backup, "撤销时移走的文件", "表格", "汇总.xlsx"), "utf8"), "汇总", "files it added are moved aside, not deleted");
});
