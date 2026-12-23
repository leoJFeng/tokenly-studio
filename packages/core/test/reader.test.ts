// read_page for models with a built-in search (reader.ts): the provider's extractor, else this computer. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILTIN_MODELS, htmlToText, localRead, pageReader, privateAddress, providerRead, webTurn, type ModelInfo } from "../src/index.ts";
import { fakeServer } from "./fake-server.ts";

const PUBLIC = "http://93.184.216.34"; // an IP literal: no DNS lookup in tests
const page = `<html><head><title>年报 &amp; 公告</title><style>.x{}</style><script>alert(1)</script></head>
<body><nav>首页 | 关于</nav><article><h1>2026 年第三季度报告</h1><p>营业收入 <b>12.5 亿元</b>，同比增长 8.3%。</p>
<ul><li>华东 5.1 亿元</li><li>华南 3.2 亿元</li></ul><table><tr><td>项目</td><td>金额</td></tr></table>
${"<p>正文段落，说明经营情况。</p>".repeat(30)}</article><footer>版权所有</footer></body></html>`;
const fakeFetch = (routes: Record<string, () => Response>): typeof fetch =>
  (async (u: string | URL) => (routes[String(u)] ?? (() => new Response("no", { status: 404 })))()) as typeof fetch;
const html = (body: string, headers: Record<string, string> = {}) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });

test("the page's article text: no scripts, styles or page furniture", () => {
  const { title, text } = htmlToText(page);
  assert.equal(title, "年报 & 公告");
  assert.match(text, /## 2026 年第三季度报告\n营业收入 12\.5 亿元，同比增长 8\.3%。/);
  assert.match(text, /- 华东 5\.1 亿元\n- 华南 3\.2 亿元/);
  assert.ok(!/alert|\.x\{|首页|版权所有/.test(text));
});

test("only public addresses: never this computer or the local network", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.1", "172.20.0.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1"]) assert.ok(privateAddress(ip), ip);
  for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111"]) assert.ok(!privateAddress(ip), ip);
  for (const u of ["http://127.0.0.1/", "http://localhost:8080/x", "http://[::1]/", "file:///C:/a.txt", "http://192.168.1.1/admin"]) await assert.rejects(localRead(u, fakeFetch({})), /本机或局域网|http/, u);
  // A redirect to the local network is refused too.
  const f = fakeFetch({ [`${PUBLIC}/go`]: () => new Response(null, { status: 302, headers: { location: "http://192.168.0.1/" } }) });
  await assert.rejects(localRead(`${PUBLIC}/go`, f), /本机或局域网/);
});

test("local read: follows redirects, decodes, limits, refuses what is not a page", async () => {
  const f = fakeFetch({
    [`${PUBLIC}/a`]: () => new Response(null, { status: 301, headers: { location: "/b" } }),
    [`${PUBLIC}/b`]: () => html(page),
    [`${PUBLIC}/gbk`]: () => new Response(Buffer.from([0x3c, 0x70, 0x3e, ...Buffer.from("x".repeat(60)), 0xd6, 0xd0, 0xce, 0xc4]), { headers: { "content-type": "text/html; charset=gbk" } }),
    [`${PUBLIC}/big`]: () => html(`<p>${"很长".repeat(20_000)}</p>`),
    [`${PUBLIC}/zip`]: () => new Response("PK", { headers: { "content-type": "application/zip" } }),
    [`${PUBLIC}/js`]: () => html("<div id=app></div><script>render()</script>"),
  });
  const p = await localRead(`${PUBLIC}/a`, f);
  assert.equal(p.url, `${PUBLIC}/b`);
  assert.equal(p.title, "年报 & 公告");
  assert.match(p.content, /12\.5 亿元/);
  assert.match((await localRead(`${PUBLIC}/gbk`, f)).content, /中文$/);
  const big = await localRead(`${PUBLIC}/big`, f);
  assert.ok(big.truncated && big.content.length === 20_000);
  await assert.rejects(localRead(`${PUBLIC}/zip`, f), /不是网页/);
  await assert.rejects(localRead(`${PUBLIC}/js`, f), /没有可读的正文/);
});

test("Qwen / 百炼: the provider's extractor reads the page; on failure this computer does", async () => {
  const bodies: Record<string, unknown>[] = [];
  let fail = false;
  const f = (async (u: string | URL, init?: RequestInit) => {
    if (String(u).endsWith("/responses")) {
      bodies.push(JSON.parse(String(init?.body)));
      if (fail) return new Response(JSON.stringify({ error: { message: "not supported" } }), { status: 400 });
      return Response.json({ output: [{ type: "reasoning" }, { type: "web_extractor_call", urls: ["x"], output: "Evidence in page: 营业收入 12.5 亿元" }, { type: "message", content: [{ type: "output_text", text: "这是三季报。" }] }] });
    }
    return String(u) === `${PUBLIC}/b` ? html(page) : new Response("no", { status: 404 });
  }) as typeof fetch;
  const qwen = { baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", key: "k", fetch: f };
  const p = await providerRead(qwen, "qwen3.8-flash", `${PUBLIC}/b`);
  assert.match(p.content, /Evidence in page: 营业收入 12\.5 亿元[\s\S]*这是三季报/);
  assert.deepEqual(bodies[0].tools, [{ type: "web_search" }, { type: "web_extractor" }]);
  assert.equal(bodies[0].enable_thinking, true);
  assert.equal(bodies[0].model, "qwen3.8-flash");
  const r = pageReader(qwen, { id: "p::qwen3.8-flash", upstream: "qwen3.8-flash" }, f);
  assert.match((await r.read(`${PUBLIC}/b`)).content, /同比增长 8\.3%/, "this computer first");
  assert.equal(bodies.length, 1, "no provider call when the page reads here");
  assert.match((await r.read(`${PUBLIC}/missing`)).content, /Evidence in page/, "the provider when this computer cannot");
  assert.equal(bodies.length, 2);
  fail = true;
  await assert.rejects(r.read(`${PUBLIC}/missing`), /网页打不开（404）/, "both failed: the local reason");
  await assert.rejects(r.read("http://127.0.0.1/"), /本机或局域网/);
  assert.equal(bodies.length, 3, "local addresses never go to the provider either");
  // Other providers never call /responses.
  await assert.rejects(pageReader({ baseUrl: "https://api.deepseek.com/v1", key: "k", fetch: f }, { id: "x", upstream: "x" }, f).read(`${PUBLIC}/missing`), /404/);
  assert.equal(bodies.length, 3);
});

test("chat: an own model with a built-in search keeps it and gets read_page", async () => {
  const srv = await fakeServer([{ calls: [{ name: "read_page", args: { url: `${PUBLIC}/b` } }] }, { text: "营收 12.5 亿元。" }]);
  try {
    const base = BUILTIN_MODELS.find((x) => x.wire === "chat")!;
    const m: ModelInfo = { ...base, id: "p1::qwen", upstream: "qwen", provider: { id: "p1", name: "千问" } as ModelInfo["provider"], webMode: "native", webPrice: 0 };
    const read: string[] = [];
    const svc = { search: async () => [], read: async (url: string) => (read.push(url), { url, title: "三季报", content: "营业收入 12.5 亿元", truncated: false }) };
    const r = await webTurn({ baseUrl: srv.baseUrl, key: "k", provider: "千问" }, { model: m, system: "s", items: [{ type: "user", text: "看下这个链接" }], web: true }, () => {}, svc);
    assert.deepEqual(read, [`${PUBLIC}/b`]);
    const body = srv.requests[0].body as { tools: { function: { name: string } }[]; enable_search?: boolean };
    assert.deepEqual(body.tools.map((t) => t.function.name), ["read_page"]);
    assert.equal(body.enable_search, true, "its own search stays on");
    assert.equal(r.items.at(-1)?.type, "assistant");
    assert.deepEqual(r.sources, [{ title: "三季报", url: `${PUBLIC}/b` }]);
  } finally {
    await srv.close();
  }
});
