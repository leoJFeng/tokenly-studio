// Number guard (docs/08): numbers shown to the user must be backed by computed output.
import assert from "node:assert/strict";
import test from "node:test";
import { evidenceFrom, specText, unbacked } from "../src/guard.ts";

const ev = evidenceFrom(["total 6367033.4 rows 958", "华东 completion 0.5689 / pct 56.89", "decline -79.23", "gap 818445.7"]);

test("rounding, 万, percentages and separators are recognised", () => {
  assert.deepEqual(unbacked("全年销售额 636.7 万元，有效 958 笔", ev), []);
  assert.deepEqual(unbacked("全年 6,367,033.40 元", ev), []);
  assert.deepEqual(unbacked("华东完成率 56.9%，差 81.8 万", ev), []);
  assert.deepEqual(unbacked("平板支架下滑 −79.2%", ev), []);
  assert.deepEqual(unbacked("完成率 0.57", ev), []);
});

test("numbers found nowhere are reported", () => {
  assert.deepEqual(unbacked("全年 640 万元", ev), ["640 万"]);
  assert.deepEqual(unbacked("华东完成率 58.2%", ev), ["58.2%"]);
});

test("years, days, list numbers and × 100% are not checked", () => {
  assert.deepEqual(unbacked("2025 年 12 月 3 日，共 5 个区域；环比 = 差 / 上周 × 100%", ev), []);
});

test("spec text covers titles, KPIs, tables and chart values, also when the spec is a JSON string", () => {
  const spec = { title: "年度", summary: ["全年 636.7 万"], blocks: [{ kind: "kpis", kpis: [{ value: "958 笔" }] }, { kind: "table", rows: [["华东", 81.8]] }, { kind: "chart", chart: { series: [{ values: [1, 2.5] }] } }] };
  const t = specText(JSON.stringify(spec));
  for (const s of ["636.7", "958", "81.8", "2.5"]) assert.ok(t.includes(s), s);
});
