// Office agent + Python sandbox (needs pyodide-dist: npm run build:python in packages/office; skipped
// when it is missing). The model is the fake API server from packages/core, so this costs nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { modelInfo } from "@tokenly-studio/core";
import { fakeServer } from "../../core/test/fake-server.ts";
import { OfficeAgent, type OfficeEvent } from "../src/index.ts";
import { NodeSandbox, PYODIDE_DIST } from "../src/node-sandbox.ts";

const ready = fs.existsSync(`${PYODIDE_DIST}/manifest.json`);
const enc = (s: string) => new TextEncoder().encode(s);
const csv = "日期,区域,金额\n2025-01-01,华东,100\n2025-01-02,华东 ,200\n2025-01-02,华东 ,200\n,,\n合计,,500\n";

test("sandbox: overview finds the problems; a call that hangs is stopped and the work kept", { skip: !ready && "pyodide-dist missing" }, async () => {
  const box = await NodeSandbox.start({ "/work/in/销售.csv": enc(csv) });
  try {
    const ov = await box.run("import tokenly_office\nprint(tokenly_office.overview())", { fresh: true });
    assert.equal(ov.error, null);
    for (const s of ["销售.csv", "完全相同的行 1 行", "合计 / 小计行 1 行", "空行 1 行", "多余空格"]) assert.ok(ov.out.includes(s), `${s}\n${ov.out}`);
    await box.run("open('/work/out/a.txt', 'w').write('kept')\nx = 1");
    const hang = await box.run("while True:\n    pass", { timeoutMs: 3000 });
    assert.ok(hang.timedOut && /重启/.test(hang.error ?? ""));
    const after = await box.run("print(open('/work/out/a.txt').read())\nprint('x' in dir())");
    assert.equal(after.out.trim(), "kept\nFalse", "files kept, variables gone");
    assert.ok(Object.keys(await box.files("/work/in")).includes("/work/in/销售.csv"), "inputs back after restart");
  } finally {
    await box.close();
  }
});

test("agent: overview goes with the first message; an unbacked number is sent back; a backed one passes", { skip: !ready && "pyodide-dist missing" }, async () => {
  const srv = await fakeServer([
    { calls: [{ name: "run_python", args: { code: "import pandas as pd\ndf = pd.read_csv('/work/in/销售.csv')\nprint(df['金额'].head(3).sum())" } }] },
    { text: "合计 900 元。" }, // 900 was never computed
    { calls: [{ name: "run_python", args: { code: "print(df['金额'].head(3).sum())" } }] },
    { text: "核对后合计 500 元。" },
  ]);
  const box = await NodeSandbox.start({ "/work/in/销售.csv": enc(csv) });
  const events: OfficeEvent[] = [];
  try {
    const agent = new OfficeAgent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: modelInfo("deepseek-v4-flash"), sandbox: box, ask: async () => "去掉", onEvent: (e) => events.push(e) });
    const answer = await agent.send("算一下合计");
    assert.equal(answer, "核对后合计 500 元。");
    const firstUser = srv.requests[0].body.messages as { role: string; content: string }[];
    assert.ok(firstUser[1].content.includes("系统预读的文件概览") && firstUser[1].content.includes("完全相同的行"), "overview in the first message");
    assert.deepEqual(agent.guardLog.map((g) => g.numbers), [["900"]]);
    assert.deepEqual(agent.guardLog[0].after, []);
    assert.ok(events.some((e) => e.type === "guard"));
    assert.equal(agent.python, 2);
  } finally {
    await box.close();
    await srv.close();
  }
});

test("agent: make_report checks the numbers, then renders a deck and a report", { skip: !ready && "pyodide-dist missing" }, async () => {
  const spec = { title: "测试", summary: ["合计 500 元"], blocks: [{ kind: "kpis", title: "合计 500 元", kpis: [{ label: "合计", value: "500" }] }, { kind: "chart", title: "华东 500", chart: { type: "column", categories: ["华东"], series: [{ name: "金额", values: [500] }] } }] };
  const srv = await fakeServer([
    { calls: [{ name: "make_report", args: { name: "汇报", spec } }] }, // 500 not computed yet → refused
    { calls: [{ name: "run_python", args: { code: "print(500)" } }] },
    { calls: [{ name: "make_report", args: { name: "汇报", spec } }] },
    { text: "做好了：合计 500 元。" },
  ]);
  const box = await NodeSandbox.start({ "/work/in/销售.csv": enc(csv) });
  try {
    const agent = new OfficeAgent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: modelInfo("deepseek-v4-flash"), sandbox: box, ask: async () => "", overview: false });
    await agent.send("做个汇报");
    const out = Object.keys(await box.files("/work/out"));
    assert.deepEqual(out.sort(), ["/work/out/汇报.docx", "/work/out/汇报.pptx"]);
    assert.equal(agent.guardLog[0]?.where, "report");
  } finally {
    await box.close();
    await srv.close();
  }
});

test("python helpers: the row ledger must add up; reconcile lists every mismatch", { skip: !ready && "pyodide-dist missing" }, async () => {
  const box = await NodeSandbox.start({ "/work/in/销售.csv": enc(csv) });
  try {
    const ok = await box.run(
      [
        "import pandas as pd, tokenly_office as to",
        "df = pd.read_csv('/work/in/销售.csv')",
        "led = to.Ledger(df, '销售')",
        "df = led.step('去掉空行', df.dropna(how='all'))",
        "df = led.step('去掉合计行', df[df['日期'] != '合计'])",
        "df = led.step('去掉重复行', df.drop_duplicates())",
        "led.note('区域去掉空格', 2)",
        "print(led.table())",
        "print(len(led.frame()))",
        "print(to.reconcile({'1月': 300, '2月': 200}, {'1月': 300, '2月': 250, '3月': 10}, '按月'))",
      ].join("\n"),
    );
    assert.equal(ok.error, null, ok.error ?? "");
    assert.match(ok.out, /读入 5 行[\s\S]*去掉空行：删除 1 行[\s\S]*= 保留 2 行/);
    assert.match(ok.out, /1 项一致，2 项不一致[\s\S]*2月：计算 200.00，参照 250.00，差 -50.00[\s\S]*3月：参照 10.00，计算结果里没有/);
    const bad = await box.run("import pandas as pd, tokenly_office as to\ndf = pd.DataFrame({'a': [1, 2, 3]})\nled = to.Ledger(df)\nled.rows = 1\nprint(led.table())");
    assert.match(bad.error ?? "", /台账对不上/);
  } finally {
    await box.close();
  }
});
