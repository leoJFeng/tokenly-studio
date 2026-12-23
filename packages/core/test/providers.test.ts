// The user's own providers (docs/11): routing, no Tokenly pricing, search modes, storage. No spend.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeServer } from "./fake-server.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-prov-"));
process.env.TOKENLY_HOME = home;
const core = await import("../src/index.ts");
const { Agent, BUILTIN_MODELS, providerModels, saveProvider, loadProviders, deleteProvider, providerKey, parseRef, modelRef, friendly, fetchProviderModels, runTurn, costUsd, nativeSearch } = core;
type Provider = import("../src/providers.ts").Provider;

function memVault() {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k) ?? null, set: (k: string, v: string) => void m.set(k, v), delete: (k: string) => void m.delete(k), m };
}
const prov = (o: Partial<Provider> = {}): Provider => ({ id: "pq1", name: "我的千问", baseUrl: "http://x/v1", wire: "chat", search: "none", models: ["qwen3.8-flash"], preset: "custom", ...o });
const ws = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-pws-")));

test("refs: provider::model, Tokenly ids are not refs", () => {
  assert.deepEqual(parseRef(modelRef("pq1", "openai/gpt-x")), { provider: "pq1", model: "openai/gpt-x" });
  assert.equal(parseRef("gpt-6.1-sol"), null);
});

test("provider models: never priced by Tokenly; search from the provider, else Tokenly, else Tavily, else none", () => {
  const own = providerModels(prov({ search: "chat" }), { kind: "tokenly", pricePer1k: 1 })[0];
  assert.equal(own.id, "pq1::qwen3.8-flash");
  assert.equal(own.upstream, "qwen3.8-flash");
  assert.equal(own.webMode, "native");
  assert.equal(own.webPrice, 0);
  assert.equal(costUsd(own, { input: 1e6, cached: 0, output: 1e6 }), 0);
  const viaTokenly = providerModels(prov(), { kind: "tokenly", pricePer1k: 1 })[0];
  assert.equal(viaTokenly.webMode, "tools");
  assert.equal(viaTokenly.webBy, "Tokenly");
  assert.equal(viaTokenly.webPrice, 1);
  const viaTavily = providerModels(prov(), { kind: "tavily" })[0];
  assert.equal(viaTavily.webBy, "Tavily");
  assert.equal(viaTavily.webPrice, 0);
  assert.equal(providerModels(prov(), null)[0].webMode, null);
  // A search mode that does not fit the wire is not used.
  assert.equal(nativeSearch({ wire: "chat", search: "responses" }), false);
});

test("agent: own-key model goes to its provider with the upstream name, no Tokenly header, $0, tokens counted", async () => {
  const tokenly = await fakeServer([]);
  const own = await fakeServer([{ text: "好的", usage: { input: 1200, output: 80 } }]);
  const p = prov({ baseUrl: own.baseUrl });
  const catalog = [...BUILTIN_MODELS, ...providerModels(p, null)];
  const usage: { costUsd: number; total: { input: number; output: number } }[] = [];
  const agent = new Agent({
    client: { baseUrl: tokenly.baseUrl, key: "sk-tokenly" },
    clientFor: (m) => (m.provider ? { baseUrl: own.baseUrl, key: "sk-own", provider: m.provider.name } : { baseUrl: tokenly.baseUrl, key: "sk-tokenly" }),
    catalog,
    model: "pq1::qwen3.8-flash",
    root: ws(),
    mode: "auto",
    approve: async () => "yes",
    onEvent: (e) => e.type === "usage" && usage.push(e as never),
  });
  await agent.send("你好");
  assert.equal(tokenly.requests.length, 0);
  assert.equal(own.requests.length, 1);
  assert.equal(own.requests[0].body.model, "qwen3.8-flash");
  assert.equal(own.requests[0].headers.authorization, "Bearer sk-own");
  assert.equal(own.requests[0].headers["x-tokenly-web"], undefined);
  assert.equal(agent.cost, 0);
  assert.equal(usage.at(-1)!.total.input, 1200);
  await tokenly.close();
  await own.close();
});

test("agent: switching to a Tokenly model mid-session goes to Tokenly, and reasoning stays with its provider", async () => {
  const tokenly = await fakeServer([{ text: "Tokenly 答" }]);
  const own = await fakeServer([{ text: "千问答" }]);
  const p = prov({ baseUrl: own.baseUrl });
  const catalog = [...BUILTIN_MODELS, ...providerModels(p, null)];
  const agent = new Agent({
    client: { baseUrl: tokenly.baseUrl, key: "sk-tokenly" },
    clientFor: (m) => (m.provider ? { baseUrl: own.baseUrl, key: "sk-own" } : { baseUrl: tokenly.baseUrl, key: "sk-tokenly" }),
    catalog,
    model: "pq1::qwen3.8-flash",
    root: ws(),
    mode: "auto",
    approve: async () => "yes",
    onEvent: () => {},
    items: [
      { type: "user", text: "早先的问题" },
      { type: "reasoning", text: "千问的思考", by: "pq1" },
      { type: "assistant", text: "早先的回答" },
    ],
  });
  await agent.send("一");
  const ownMsgs = own.requests[0].body.messages as { role: string; reasoning_content?: string }[];
  assert.equal(ownMsgs.find((m) => m.role === "assistant")?.reasoning_content, "千问的思考");
  agent.setModel("deepseek-v4-flash");
  await agent.send("二");
  assert.equal(tokenly.requests.length, 1);
  assert.equal(tokenly.requests[0].body.model, "deepseek-v4-flash");
  assert.equal(tokenly.requests[0].headers["x-tokenly-web"], "client");
  const tkMsgs = tokenly.requests[0].body.messages as { reasoning_content?: string }[];
  assert.ok(tkMsgs.every((m) => !m.reasoning_content), "another provider's reasoning must not reach Tokenly");
  assert.ok(agent.cost > 0, "the Tokenly turn is priced");
  await tokenly.close();
  await own.close();
});

test("chat-param search: enable_search is sent only for own-key native search with web on", async () => {
  const srv = await fakeServer([{ text: "a" }, { text: "b" }]);
  const c = { baseUrl: srv.baseUrl, key: "k" };
  const [m] = providerModels(prov({ search: "chat" }), null);
  await runTurn(c, { model: m, system: "s", items: [{ type: "user", text: "q" }], web: true }, () => {});
  await runTurn(c, { model: m, system: "s", items: [{ type: "user", text: "q" }], web: false }, () => {});
  assert.equal(srv.requests[0].body.enable_search, true);
  assert.equal(srv.requests[1].body.enable_search, undefined);
  await srv.close();
});

test("compaction on an own-key model uses that model, not Tokenly's cheap one", async () => {
  const own = await fakeServer([{ text: "完成" }]);
  const tokenly = await fakeServer([]);
  const p = prov({ baseUrl: own.baseUrl, context: 2000 });
  const big = "x".repeat(3000);
  const agent = new Agent({
    client: { baseUrl: tokenly.baseUrl, key: "t" },
    clientFor: (m) => (m.provider ? { baseUrl: own.baseUrl, key: "o" } : { baseUrl: tokenly.baseUrl, key: "t" }),
    catalog: providerModels(p, null),
    model: "pq1::qwen3.8-flash",
    root: ws(),
    mode: "auto",
    approve: async () => "yes",
    onEvent: () => {},
    items: Array.from({ length: 16 }, (_, i) => ({ type: i % 2 ? "assistant" : "user", text: big }) as const),
  });
  await agent.compact(true);
  assert.equal(tokenly.requests.length, 0);
  assert.equal(own.requests[0].body.model, "qwen3.8-flash");
  await own.close();
  await tokenly.close();
});

test("errors on own keys name the provider and never point at Tokenly's balance", () => {
  assert.match(friendly(429, "insufficient_quota: you have used up", "我的千问"), /我的千问 的额度或余额已用完/);
  assert.match(friendly(401, "bad key", "DeepSeek"), /DeepSeek 的 key 无效/);
  assert.doesNotMatch(friendly(403, "insufficient balance", "Kimi"), /viptokenly/);
  assert.match(friendly(403, "insufficient quota"), /viptokenly/);
});

test("provider-reported cost is read from usage", async () => {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.00042 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  const [m] = providerModels(prov(), null);
  const r = await runTurn({ baseUrl: base, key: "k" }, { model: m, system: "s", items: [{ type: "user", text: "q" }] }, () => {});
  assert.equal(r.usage.cost, 0.00042);
  srv.close();
});

test("storage: settings in providers.json, the key only in the vault", () => {
  const v = memVault();
  const saved = saveProvider(prov({ id: "", baseUrl: "https://api.example.com/v1/chat/completions/" }), "sk-secret-1234", v);
  assert.match(saved.id, /^p[0-9a-f]{6}$/);
  assert.equal(saved.baseUrl, "https://api.example.com/v1");
  const onDisk = fs.readFileSync(path.join(home, "providers.json"), "utf8");
  assert.ok(!onDisk.includes("sk-secret"), "no key in the file");
  assert.equal(providerKey(saved.id, v), "sk-secret-1234");
  assert.equal(loadProviders().length, 1);
  saveProvider({ ...saved, name: "改名" }, undefined, v); // key kept
  assert.equal(providerKey(saved.id, v), "sk-secret-1234");
  assert.equal(loadProviders()[0].name, "改名");
  deleteProvider(saved.id, v);
  assert.equal(loadProviders().length, 0);
  assert.equal(providerKey(saved.id, v), null);
  assert.throws(() => saveProvider(prov({ baseUrl: "ftp://x" }), "k", v), /http/);
});

test("model list from GET /models", async () => {
  const srv = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer good") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen3.8-max" }, { id: "wan2.7-image" }, { id: "qwen3.8-max" }] }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  assert.deepEqual(await fetchProviderModels(base, "good"), ["qwen3.8-max", "wan2.7-image"]);
  await assert.rejects(fetchProviderModels(base, "bad"), /key 无效/);
  srv.close();
});

test("an own-provider model missing from the catalog is never sent to Tokenly", () => {
  assert.throws(() => core.modelInfo("pq1::qwen3.8-flash", BUILTIN_MODELS), /你自己服务商的模型/);
  assert.equal(core.modelInfo("some-new-tokenly-model", BUILTIN_MODELS).wire, "chat");
});

test("own provider rejecting max_tokens: retried once without it", async () => {
  const bodies: Record<string, unknown>[] = [];
  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const b = JSON.parse(raw);
    bodies.push(b);
    if (b.max_tokens) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "Invalid max_tokens value, the valid range of max_tokens is [1, 8192]" } }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`;
  const [m] = providerModels(prov(), null);
  const r = await runTurn({ baseUrl: base, key: "k", provider: "DeepSeek" }, { model: m, system: "s", items: [{ type: "user", text: "q" }] }, () => {});
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].max_tokens, undefined);
  assert.deepEqual(r.items, [{ type: "assistant", text: "ok" }]);
  srv.close();
});

/** A fake Anthropic /v1/messages: replays turns as Anthropic SSE events, records requests. */
async function fakeAnthropic(turns: { text?: string; tool?: { name: string; input: Record<string, unknown> }; search?: boolean }[]) {
  const reqs: { headers: http.IncomingHttpHeaders; body: Record<string, unknown>; url: string }[] = [];
  let n = 0;
  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    reqs.push({ headers: req.headers, body: JSON.parse(raw || "{}"), url: req.url ?? "" });
    const t = turns[n++] ?? { text: "（完）" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const ev = (type: string, o: Record<string, unknown>) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev("message_start", { message: { usage: { input_tokens: 300, cache_read_input_tokens: 700, output_tokens: 1 } } });
    let i = 0;
    if (t.search) {
      ev("content_block_start", { index: i, content_block: { type: "server_tool_use", id: "srv1", name: "web_search" } });
      ev("content_block_stop", { index: i++ });
    }
    if (t.text) {
      ev("content_block_start", { index: i, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: i, delta: { type: "text_delta", text: t.text.slice(0, 2) } });
      ev("content_block_delta", { index: i, delta: { type: "text_delta", text: t.text.slice(2) } });
      ev("content_block_stop", { index: i++ });
    }
    if (t.tool) {
      const j = JSON.stringify(t.tool.input);
      ev("content_block_start", { index: i, content_block: { type: "tool_use", id: `tu_${n}`, name: t.tool.name, input: {} } });
      ev("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: j.slice(0, 4) } });
      ev("content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: j.slice(4) } });
      ev("content_block_stop", { index: i++ });
    }
    ev("message_delta", { delta: { stop_reason: t.tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 42 } });
    ev("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`, reqs, close: () => srv.close() };
}

test("Anthropic format: x-api-key auth, tools as input_schema, tool_use / tool_result round trip, usage", async () => {
  const srv = await fakeAnthropic([{ text: "我先看看", tool: { name: "list_dir", input: { path: "." } } }, { text: "看完了" }]);
  const p = prov({ baseUrl: srv.base, wire: "anthropic", models: ["claude-x"] });
  const catalog = providerModels(p, null);
  const usage: { total: { input: number; cached: number; output: number } }[] = [];
  const agent = new Agent({
    client: { baseUrl: "http://127.0.0.1:9/v1", key: "" },
    clientFor: () => ({ baseUrl: srv.base, key: "sk-ant-test", provider: p.name }),
    catalog,
    model: catalog[0].id,
    root: ws(),
    mode: "auto",
    approve: async () => "yes",
    onEvent: (e) => e.type === "usage" && usage.push(e as never),
  });
  const answer = await agent.send("看一下项目");
  assert.equal(answer, "看完了");
  const [first, second] = srv.reqs;
  assert.ok(first.url.endsWith("/v1/messages"));
  assert.equal(first.headers["x-api-key"], "sk-ant-test");
  assert.equal(first.headers["anthropic-version"], "2023-06-01");
  assert.equal(first.headers.authorization, undefined);
  assert.equal(first.body.model, "claude-x");
  assert.deepEqual((first.body.system as { cache_control?: unknown }[])[0].cache_control, { type: "ephemeral" }); // marked for caching (docs/16 §6)
  const tool = (first.body.tools as { name: string; input_schema?: unknown }[]).find((t) => t.name === "list_dir");
  assert.ok(tool?.input_schema, "tools carry input_schema");
  const msgs = second.body.messages as { role: string; content: { type: string; id?: string; tool_use_id?: string; input?: unknown }[] }[];
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant", "user"]);
  const use = msgs[1].content.find((b) => b.type === "tool_use")!;
  assert.deepEqual(use.input, { path: "." });
  assert.equal(msgs[2].content[0].type, "tool_result");
  assert.equal(msgs[2].content[0].tool_use_id, use.id);
  assert.deepEqual(usage[0].total, { input: 1000, cached: 700, output: 42 });
  srv.close();
});

test("Anthropic format: native web search tool is added and counted", async () => {
  const srv = await fakeAnthropic([{ search: true, text: "今天是好日子" }]);
  const [m] = providerModels(prov({ baseUrl: srv.base, wire: "anthropic", search: "anthropic", models: ["claude-x"] }), null);
  assert.equal(m.webMode, "native");
  const r = await runTurn({ baseUrl: srv.base, key: "k", provider: "A" }, { model: m, system: "s", items: [{ type: "user", text: "q" }], web: true }, () => {});
  assert.ok((srv.reqs[0].body.tools as { type?: string }[]).some((t) => t.type === "web_search_20250305"));
  assert.equal(r.searches, 1);
  assert.deepEqual(r.items, [{ type: "assistant", text: "今天是好日子" }]);
  srv.close();
});

test("new models: only chat models not seen before; the first check only records", () => {
  assert.deepEqual(core.newModels(prov({ known: undefined }), ["a", "b"]), []);
  assert.deepEqual(core.newModels(prov({ known: ["qwen3.8-flash", "old"] }), ["qwen3.8-flash", "old", "qwen4-max", "wan3.0-video"]), ["qwen4-max"]);
});

test("compaction: a tool call written out instead of a summary is retried, then summarised by rule", async () => {
  const dsml = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="run_command">\n<｜DSML｜ parameter name="command" string="true">git status</｜DSML｜ parameter>';
  const make = async (summaries: string[]) => {
    const own = await fakeServer([], summaries);
    const p = prov({ baseUrl: own.baseUrl, context: 2000 });
    const agent = new Agent({
      client: { baseUrl: own.baseUrl, key: "o" },
      clientFor: () => ({ baseUrl: own.baseUrl, key: "o" }),
      catalog: providerModels(p, null),
      model: "pq1::qwen3.8-flash",
      root: ws(),
      mode: "auto",
      approve: async () => "yes",
      onEvent: () => {},
      items: [
        { type: "user", text: "把 add 函数的 bug 修好" },
        { type: "tool_call", id: "c1", name: "edit_file", args: '{"path": "src/add.ts", "old_string": "a-b", "new_string": "a+b"}' },
        { type: "tool_result", id: "c1", output: "已修改" },
        ...Array.from({ length: 14 }, (_, i) => ({ type: i % 2 ? "assistant" : "user", text: "x".repeat(300) }) as const),
      ],
    });
    await agent.compact(true);
    return { own, agent, summary: (agent.items[0] as { type: string; text: string }) };
  };
  // Retried once with a stricter request; the good second answer is kept.
  const a = await make([dsml, "- 用户要修 add 函数；已把 src/add.ts 的 a-b 改成 a+b；下一步：跑测试。"]);
  assert.equal(a.summary.type, "summary");
  assert.match(a.summary.text, /src\/add\.ts/);
  const reqs = a.own.requests.map((q) => JSON.stringify(q.body));
  assert.equal(reqs.length, 2);
  assert.match(reqs[0], /<transcript>/);
  assert.match(reqs[1], /上一次你没有输出总结/);
  await a.own.close();
  // Both bad: the record boiled down by rule (the user's ask and the files changed survive).
  const b = await make([dsml, "好"]);
  assert.ok(!b.summary.text.includes("DSML"));
  assert.match(b.summary.text, /模型总结失败[\s\S]*把 add 函数的 bug 修好[\s\S]*src\/add\.ts/);
  await b.own.close();
});
