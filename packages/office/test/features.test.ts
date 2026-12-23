// docs/18 office features: pictures / scanned PDFs through a vision model, page edits of a report, previews,
// remember, and the request shape of pictures. The model is the fake API server; costs nothing.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { modelInfo, runTurn } from "@tokenly-studio/core";
import { fakeServer } from "../../core/test/fake-server.ts";
import { OfficeAgent, previewHtml, previewPages, replacePage, type OfficeEvent, type PreviewData } from "../src/index.ts";
import { officeSystemPrompt, officeTools } from "../src/prompt.ts";
import { NodeSandbox, PYODIDE_DIST } from "../src/node-sandbox.ts";

const ready = fs.existsSync(`${PYODIDE_DIST}/manifest.json`);
const enc = (s: string) => new TextEncoder().encode(s);
const spec = {
  title: "测试汇报",
  summary: ["合计 500 元"],
  blocks: [
    { kind: "kpis", title: "合计 500 元", kpis: [{ label: "合计", value: "500" }] },
    { kind: "bullets", title: "要点", points: ["华东最多"] },
  ],
};

test("replacePage: cover, summary and blocks by PowerPoint page number", () => {
  const cover = replacePage(spec, 1, { title: "新标题" }) as typeof spec;
  assert.equal(cover.title, "新标题");
  assert.equal((replacePage(spec, 2, { points: ["新结论"] }) as typeof spec).summary[0], "新结论");
  const p4 = replacePage(spec, 4, { kind: "bullets", title: "改过", points: ["x"] }) as typeof spec;
  assert.equal(p4.blocks[1].title, "改过");
  assert.equal(p4.blocks[0].title, "合计 500 元");
  assert.equal(spec.blocks[1].title, "要点", "the original is not changed");
  assert.match(String(replacePage(spec, 5, {})), /没有第 5 页：这份汇报共 4 页/);
  assert.match(String(replacePage(spec, 2, { kind: "bullets" })), /核心结论/);
  const noSummary = { ...spec, summary: [] };
  assert.equal((replacePage(noSummary, 2, { kind: "bullets", title: "第一块" }) as typeof spec).blocks[0].title, "第一块");
});

test("the prompt and tools change only with what the task may do", () => {
  const base = officeSystemPrompt();
  assert.ok(base.includes("# No web") && !base.includes("# Web") && !base.includes("organize_files") && !base.includes("export_pdf"));
  assert.ok(base.includes("read_image") && base.includes("update_report_page") && base.includes("remember"));
  const all = officeSystemPrompt({ web: true, organize: true, pdf: true, notes: "- 金额用万元" });
  for (const s of ["# Web", "organize_files", "export_pdf", "金额用万元"]) assert.ok(all.includes(s), s);
  assert.deepEqual(officeTools().map((t) => t.name).filter((n) => ["organize_files", "export_pdf"].includes(n)), []);
  assert.ok(officeTools({ organize: true, pdf: true }).some((t) => t.name === "organize_files"));
});

test("pictures go to the model in each wire's format", async () => {
  const srv = await fakeServer([{ text: "看到了" }, { text: "看到了" }]);
  const images = [{ mime: "image/png", data: "QUJD" }];
  try {
    await runTurn({ baseUrl: srv.baseUrl, key: "k" }, { model: modelInfo("deepseek-v4-flash"), system: "s", items: [{ type: "user", text: "这是什么", images }] }, () => {});
    const content = (srv.requests[0].body.messages as { content: unknown }[])[1].content as Record<string, unknown>[];
    assert.deepEqual(content[0], { type: "text", text: "这是什么" });
    assert.deepEqual(content[1], { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } });
    // Without pictures the message stays a plain string (cache prefixes unchanged).
    await runTurn({ baseUrl: srv.baseUrl, key: "k" }, { model: modelInfo("deepseek-v4-flash"), system: "s", items: [{ type: "user", text: "只有字" }] }, () => {});
    assert.equal((srv.requests[1].body.messages as { content: unknown }[])[1].content, "只有字");
  } finally {
    await srv.close();
  }
});

test("read_image: a picture and a scanned PDF page reach the vision model; the text becomes evidence", { skip: !ready && "pyodide-dist missing" }, async () => {
  const srv = await fakeServer([
    { calls: [{ name: "read_image", args: { path: "票据/发票.png", question: "金额" } }] },
    { text: "发票号码 12345678，金额 1,280.00 元" }, // the vision model
    { calls: [{ name: "read_image", args: { path: "/work/in/票据/扫描.pdf", pages: [1] } }] },
    { text: "第 1 页：合同金额 9,999 元" },
    { calls: [{ name: "read_image", args: { path: "/work/in/票据/发票.png", question: "日期" } }] }, // read before: no vision call
    { calls: [{ name: "read_image", args: { path: "票据/不存在.png" } }] },
    { text: "发票金额 1,280.00 元，合同金额 9,999 元。" },
  ]);
  const box = await NodeSandbox.start({ "/work/in/票据/说明.txt": enc("票据") });
  const events: OfficeEvent[] = [];
  try {
    const made = await box.run(
      "from PIL import Image, ImageDraw, JpegImagePlugin\nim = Image.new('RGB', (300, 120), 'white')\nImageDraw.Draw(im).text((10, 40), 'INVOICE 1280.00', fill='black')\nim.save('/work/in/票据/发票.png')\nim.save('/work/in/票据/扫描.pdf')\nprint('ok')",
    );
    assert.equal(made.error, null, made.error ?? "");
    const ov = await box.run("import tokenly_office\nprint(tokenly_office.overview())", { fresh: true });
    assert.match(ov.out, /发票\.png[\s\S]*read_image/);
    assert.match(ov.out, /扫描\.pdf[\s\S]*扫描件/);
    const agent = new OfficeAgent({ client: { baseUrl: srv.baseUrl, key: "k" }, model: modelInfo("deepseek-v4-flash"), sandbox: box, ask: async () => "", overview: false, recheck: false, onEvent: (e) => events.push(e) });
    const answer = await agent.send("看看票据金额");
    assert.equal(answer, "发票金额 1,280.00 元，合同金额 9,999 元。");
    assert.deepEqual(agent.guardLog, [], "numbers read from pictures count as evidence");
    const look = srv.requests[1].body.messages as { role: string; content: Record<string, unknown>[] }[];
    assert.match(String(look[0].content), /read pictures/);
    assert.match(String(look[1].content[0].text), /发票\.png[\s\S]*问题：金额/);
    assert.match(String((look[1].content[1].image_url as { url: string }).url), /^data:image\/jpeg;base64,\/9j\//);
    const page = srv.requests[3].body.messages as { content: Record<string, unknown>[] }[];
    assert.match(String(page[1].content[0].text), /扫描\.pdf 第 1 页/);
    assert.equal(agent.looks, 2);
    const result = (srv.requests[6].body.messages as { role: string; content: string }[]).filter((m) => m.role === "tool").map((m) => m.content);
    assert.match(result[2], /之前已识别过[\s\S]*1,280\.00/);
    assert.match(result[3], /找不到文件/);
    assert.equal(srv.requests.length, 7, "the second look at the same picture sends nothing to the vision model");
    assert.ok(events.some((e) => e.type === "action" && e.label.startsWith("看图") && e.output?.includes("1,280.00")));
  } finally {
    await box.close();
    await srv.close();
  }
});

test("update_report_page re-renders one page; previews show the deck, the document and the workbook", { skip: !ready && "pyodide-dist missing" }, async () => {
  const newBlock = { kind: "bullets", title: "改过的要点", points: ["华东 500 元"] };
  const srv = await fakeServer([
    { calls: [{ name: "run_python", args: { code: "import pandas as pd\npd.DataFrame({'区域': ['华东'], '金额': [500]}).to_excel('/work/out/表.xlsx', index=False)\nprint(500)" } }] },
    { calls: [{ name: "make_report", args: { name: "汇报", spec } }] },
    { calls: [{ name: "update_report_page", args: { name: "汇报", page: 4, block: newBlock } }] },
    { calls: [{ name: "update_report_page", args: { name: "汇报", page: 9, block: newBlock } }] },
    { calls: [{ name: "remember", args: { fact: "金额统一用万元" } }] },
    { text: "改好了。" },
  ]);
  const box = await NodeSandbox.start({ "/work/in/a.txt": enc("x") });
  const facts: string[] = [];
  try {
    const agent = new OfficeAgent({ client: { baseUrl: srv.baseUrl, key: "k" }, model: modelInfo("deepseek-v4-flash"), sandbox: box, ask: async () => "", overview: false, recheck: false, remember: (f) => facts.push(f) });
    await agent.send("做个汇报，再改第 4 页");
    const results = (srv.requests[5].body.messages as { role: string; content: string }[]).filter((m) => m.role === "tool").map((m) => m.content);
    assert.match(results[1], /^已生成 汇报\.pptx（4 页）/);
    assert.match(results[2], /^已生成 汇报\.pptx（4 页）.*（改了第 4 页）/);
    assert.match(results[3], /没有第 9 页/);
    assert.equal(results[4], "已记住，以后的任务都会用到");
    assert.deepEqual(facts, ["金额统一用万元"]);
    assert.equal((agent.specFor("汇报.pptx")?.blocks as { title: string }[])[1].title, "改过的要点");

    // The same specs come back when the task is reopened.
    const again = new OfficeAgent({ client: { baseUrl: srv.baseUrl, key: "k" }, model: modelInfo("deepseek-v4-flash"), sandbox: box, ask: async () => "", items: agent.items });
    assert.equal((again.specFor("汇报.pptx")?.blocks as { title: string }[])[1].title, "改过的要点");

    await box.write("/tmp/preview/spec.json", enc(JSON.stringify(agent.specFor("汇报.pptx"))));
    const look = async (p: string, specPath = "None") => JSON.parse((await box.run(`import office_view\nprint(office_view.preview(${JSON.stringify(p)}, ${specPath}))`, { fresh: true })).out.trim()) as PreviewData;
    const deck = await look("/work/out/汇报.pptx", '"/tmp/preview/spec.json"');
    assert.equal(deck.kind, "pptx");
    assert.equal(previewPages(deck), 4);
    const html = previewHtml(deck, "汇报.pptx");
    assert.ok(html.includes("核心结论") && html.includes("改过的要点") && html.includes('data-page="4"'));
    assert.ok(html.includes("Content-Security-Policy") && !html.includes("<script"));
    const plain = await look("/work/out/汇报.pptx");
    assert.equal(previewPages(plain), 4, "without the spec, the text of each slide");
    const doc = await look("/work/out/汇报.docx");
    assert.equal(doc.kind, "docx");
    assert.ok(previewHtml(doc).includes("改过的要点"));
    const xl = await look("/work/out/表.xlsx");
    assert.equal(xl.kind, "xlsx");
    assert.ok(previewHtml(xl).includes("<td>华东</td>"));
  } finally {
    await box.close();
    await srv.close();
  }
});

test("previewHtml escapes text and drops anything but base64 pictures", () => {
  const html = previewHtml({ kind: "docx", blocks: [{ t: "p", text: "<script>alert(1)</script>" }, { t: "img", mime: "image/svg+xml", data: "PHN2Zz4=" }, { t: "img", mime: "image/png", data: "QUJD" }] });
  assert.ok(!html.includes("<script>alert"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(!html.includes("svg+xml"));
  assert.ok(html.includes('src="data:image/png;base64,QUJD"'));
});

test("preview works out formulas saved without results, and shows numbers as their cell format says", { skip: !ready && "pyodide-dist missing" }, async () => {
  const box = await NodeSandbox.start({ "/work/in/a.txt": enc("x") });
  try {
    const r = await box.run(
      [
        "import json, openpyxl, office_view",
        "wb = openpyxl.Workbook(); ws = wb.active; ws.title = '明细'",
        "ws.append(['区域', '金额', '税率', '税额'])",
        "for row in [['华东', 1280, 0.06], ['华南', 8500, 0.06], ['华东', 3600, 0.06]]: ws.append(row)",
        "for i in range(2, 5): ws[f'D{i}'] = f'=ROUND(B{i}*C{i},2)'",
        "ws['A5'] = '合计'; ws['B5'] = '=SUM(B2:B4)'; ws['D5'] = '=SUM(D2:D4)'; ws['C2'].number_format = '0.0%'; ws['B5'].number_format = '#,##0.00'",
        "s = wb.create_sheet('汇总')",
        "s['A1'] = '华东'; s['B1'] = \"=SUMIFS('明细'!B2:B4,'明细'!A2:A4,A1)\"; s['C1'] = '=COUNTIFS(明细!A2:A4,\"华东\")'",
        "s['A2'] = '=\"共 \"&COUNTA(明细!A2:A4)&\" 行\"'; s['B2'] = '=IF(明细!B5>10000,\"超标\",\"正常\")'; s['C2'] = '=XLOOKUP(1,2,3)'",
        "wb.save('/work/out/f.xlsx')",
        "d = json.loads(office_view.preview('/work/out/f.xlsx'))",
        "print(json.dumps([sh['rows'] for sh in d['sheets']], ensure_ascii=False)); print(d['sheets'][1]['formulas'])",
      ].join("\n"),
    );
    assert.equal(r.error, null, r.error ?? "");
    const [lines, left] = r.out.trim().split("\n");
    const [detail, sum] = JSON.parse(lines) as string[][][];
    assert.deepEqual(detail[1], ["华东", "1,280", "6.0%", "76.8"]);
    assert.deepEqual(detail[4], ["合计", "13,380.00", "", "802.8"]);
    assert.deepEqual(sum[0], ["华东", "4,880", "2"]);
    assert.deepEqual(sum[1], ["共 3 行", "超标", "=XLOOKUP(1,2,3)"], "an unsupported function keeps its formula");
    assert.equal(left, "1");
  } finally {
    await box.close();
  }
});
