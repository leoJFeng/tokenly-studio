// Web search in the coding agent (docs/06 A/B): on → GPT gets its own tool, other models get
// web_search / read_page run by the client; off → no web tools; every request says the client
// handles web itself (X-Tokenly-Web: client) so the platform does not add it (FTokenly docs/26).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Agent, modelInfo, type AgentEvent, type ModelInfo, type WebService } from "../src/index.ts";
import { fakeServer } from "./fake-server.ts";

const deepseek: ModelInfo = { ...modelInfo("deepseek-v4-flash"), webMode: "tools", webPrice: 1 };
const gpt: ModelInfo = { ...modelInfo("gpt-6.1-sol"), webMode: "native", webPrice: 14 };
const catalog = [deepseek, gpt];

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-web-"));
  fs.writeFileSync(path.join(root, "package.json"), '{ "dependencies": { "next": "14.2.3" } }');
  return root;
}
function service() {
  const asked: string[] = [];
  const svc: WebService = {
    search: async (q) => (asked.push(`search:${q}`), [{ title: "next - npm", url: "https://www.npmjs.com/package/next", snippet: "16.4.6" }]),
    read: async (u) => (asked.push(`read:${u}`), { title: "next", url: u, content: "Version 16.4.6", truncated: false }),
  };
  return { svc, asked };
}
const toolNames = (body: Record<string, unknown>) => ((body.tools as { name?: string; type?: string; function?: { name: string } }[]) ?? []).map((t) => t.function?.name ?? t.name ?? t.type);

test("tools models: web_search / read_page run by the client, shown and billed", async () => {
  const srv = await fakeServer([
    { calls: [{ name: "read_file", args: { path: "package.json" } }, { name: "web_search", args: { query: "next latest" } }] },
    { calls: [{ name: "read_page", args: { url: "https://www.npmjs.com/package/next" } }] },
    { text: "项目 14.2.3，最新 16.4.6。" },
  ]);
  const { svc, asked } = service();
  const ev: AgentEvent[] = [];
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", web: true, webService: svc, approve: async () => "yes", onEvent: (e) => ev.push(e) });
  const answer = await agent.send("next 版本？");
  await srv.close();
  assert.equal(answer, "项目 14.2.3，最新 16.4.6。");
  assert.deepEqual(asked, ["search:next latest", "read:https://www.npmjs.com/package/next"]);
  for (const r of srv.requests) {
    assert.equal(r.headers["x-tokenly-web"], "client");
    assert.ok(toolNames(r.body).includes("web_search") && toolNames(r.body).includes("read_page"));
    assert.match(String((r.body.messages as { content: string }[])[0].content), /web_search and read a page with read_page/);
  }
  // Results stay in the conversation, so the next turn sees them.
  assert.ok(agent.items.some((i) => i.type === "tool_result" && i.output.includes("16.4.6")));
  const rows = ev.filter((e) => e.type === "tool_start").map((e) => (e as { description: string }).description);
  assert.ok(rows.includes("搜索：next latest") && rows.includes("读取：www.npmjs.com/package/next"), rows.join(" | "));
  assert.equal(agent.searches, 2);
  // 3 rounds of 100 in / 10 out at deepseek-v4-flash prices, plus 2 calls at $1 / 1K.
  const tokens = 3 * ((100 * 0.19 + 10 * 0.51) / 1e6);
  assert.ok(Math.abs(agent.cost - (tokens + 0.002)) < 1e-9, String(agent.cost));
});

test("off: no web tools, and the platform is told not to add any", async () => {
  const srv = await fakeServer([{ text: "好的" }]);
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", web: false, approve: async () => "yes", onEvent: () => {} });
  await agent.send("hi");
  await srv.close();
  const r = srv.requests[0];
  assert.equal(r.headers["x-tokenly-web"], "client");
  assert.ok(!toolNames(r.body).includes("web_search"));
  assert.doesNotMatch(String((r.body.messages as { content: string }[])[0].content), /search the web/);
});

test("GPT: its own web_search tool when on, none when off; switchable mid-session", async () => {
  const srv = await fakeServer([{ text: "a" }, { text: "b" }]);
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: gpt.id, catalog, root: project(), mode: "read-only", web: true, approve: async () => "yes", onEvent: () => {} });
  await agent.send("1");
  agent.setWeb(false);
  await agent.send("2");
  await srv.close();
  assert.ok(toolNames(srv.requests[0].body).includes("web_search"));
  assert.ok(!toolNames(srv.requests[0].body).includes("read_page"), "GPT does not get our functions");
  assert.ok(!toolNames(srv.requests[1].body).includes("web_search"));
  assert.ok(srv.requests.every((r) => r.headers["x-tokenly-web"] === "client"));
});

// FClear session 2026-12-07: deepseek thought until max_tokens and returned no tool call; the task ended silently.
test("cut off at the output limit with no tool call: nudge and go on; pause after repeated cuts", async () => {
  const srv = await fakeServer([{ cut: true }, { calls: [{ name: "read_file", args: { path: "package.json" } }] }, { text: "完成" }]);
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", approve: async () => "yes", onEvent: () => {} });
  assert.equal(await agent.send("做吧"), "完成");
  assert.equal(srv.requests.length, 3);
  assert.ok(agent.items.some((i) => i.type === "user" && i.text.startsWith("（Studio 自动提示）")));
  await srv.close();

  const srv2 = await fakeServer([{ cut: true }, { cut: true }, { cut: true }, { text: "不该到这里" }]);
  const ev: AgentEvent[] = [];
  const a2 = new Agent({ client: { baseUrl: srv2.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", approve: async () => "yes", onEvent: (e) => ev.push(e) });
  await a2.send("做吧");
  await srv2.close();
  assert.equal(srv2.requests.length, 3);
  assert.equal((ev.at(-1) as { stopped?: string }).stopped, "length");
});

test("connection breaks (fetch failed, cut mid-answer): the step runs again; after 3 tries it stops with a clear error", async () => {
  const srv = await fakeServer([{ drop: "start" }, { drop: true }, { text: "完成" }]);
  const ev: AgentEvent[] = [];
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", approve: async () => "yes", onEvent: (e) => ev.push(e), netRetryWaits: [0, 0, 0] });
  assert.equal(await agent.send("做吧"), "完成");
  await srv.close();
  assert.equal(srv.requests.length, 3);
  assert.equal(ev.filter((e) => e.type === "retry").length, 2);
  // The half answer of the broken step is not kept in the history.
  assert.ok(!agent.items.some((i) => i.type === "assistant" && i.text.includes("写到一半")));

  const srv2 = await fakeServer([{ drop: "start" }, { drop: "start" }, { drop: "start" }, { drop: "start" }, { text: "不该到这里" }]);
  const a2 = new Agent({ client: { baseUrl: srv2.baseUrl, key: "sk-t" }, model: deepseek.id, catalog, root: project(), mode: "read-only", approve: async () => "yes", onEvent: () => {}, netRetryWaits: [0, 0, 0] });
  await assert.rejects(a2.send("做吧"), /连接Tokenly失败，已重试 3 次.*fetch failed.*继续/);
  await srv2.close();
  assert.equal(srv2.requests.length, 4);
});
