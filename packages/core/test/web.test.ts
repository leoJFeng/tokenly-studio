// webTurn (FTokenly docs/24): non-GPT models search through Tokenly's web search service; GPT keeps its own tool.
import assert from "node:assert/strict";
import test from "node:test";
import { modelInfo, webTurn, type Item, type ModelInfo, type StreamEvent, type WebService } from "../src/index.ts";
import { fakeServer } from "./fake-server.ts";

const deepseek: ModelInfo = { ...modelInfo("deepseek-v4-flash"), webMode: "tools", webPrice: 0 };
const gpt: ModelInfo = { ...modelInfo("gpt-6-luna"), webMode: "native", webPrice: 14 };

/** A web service stub that records what the client asked it to search / read. */
function fakeService() {
  const asked: string[] = [];
  const svc: WebService = {
    search: async (q) => {
      asked.push(`search:${q}`);
      return [{ title: "香港天文台", url: "https://www.hko.gov.hk/", snippet: "今天晴，15-22℃" }];
    },
    read: async (u) => {
      asked.push(`read:${u}`);
      return { title: "天文台", url: u, content: "今天晴，最高 22℃。", truncated: false };
    },
  };
  return { svc, asked };
}

test("tools model: searches, reads a page, then answers; usage summed, sources kept", async () => {
  const s = await fakeServer([
    { calls: [{ name: "web_search", args: { query: "香港 天气" } }], usage: { input: 100, output: 10 } },
    { calls: [{ name: "read_page", args: { url: "https://www.hko.gov.hk/" } }], usage: { input: 200, output: 10 } },
    { text: "香港今天晴，15-22℃。[天文台](https://www.hko.gov.hk/)", usage: { input: 300, output: 20 } },
  ]);
  const { svc, asked } = fakeService();
  const events: StreamEvent[] = [];
  const items: Item[] = [{ type: "user", text: "香港今天天气？" }];
  const r = await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: deepseek, system: "sys", items, web: true }, (e) => events.push(e), svc);
  await s.close();
  assert.deepEqual(asked, ["search:香港 天气", "read:https://www.hko.gov.hk/"]);
  assert.equal(r.searches, 2);
  assert.deepEqual(r.usage, { input: 600, cached: 0, output: 40 });
  assert.equal(r.sources[0].url, "https://www.hko.gov.hk/");
  assert.ok(r.items.some((i) => i.type === "assistant" && i.text.startsWith("香港今天晴")));
  assert.ok(events.some((e) => e.type === "searching" && e.query === "香港 天气"));
  // The tools were offered, the date is in the system prompt, and results went back to the model.
  const last = s.requests.at(-1)!.body as { tools?: { function: { name: string } }[]; messages: { role: string; content: string }[] };
  assert.deepEqual(last.tools?.map((t) => t.function.name), ["web_search", "read_page"]);
  assert.match(last.messages[0].content, /当前日期：\d{4}-\d{2}-\d{2}/);
  assert.ok(last.messages.some((m) => m.role === "tool" && m.content.includes("最高 22℃")));
  assert.equal(items.length, 1, "the caller's history is not changed");
});

test("web off, or a model that cannot search: a plain reply, no tools", async () => {
  const s = await fakeServer([{ text: "好的" }, { text: "好的" }]);
  const { svc, asked } = fakeService();
  const r1 = await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: deepseek, system: "sys", items: [{ type: "user", text: "hi" }], web: false }, () => {}, svc);
  const none: ModelInfo = { ...deepseek, webMode: null };
  const r2 = await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: none, system: "sys", items: [{ type: "user", text: "hi" }], web: true }, () => {}, svc);
  await s.close();
  assert.equal(r1.searches + r2.searches, 0);
  assert.equal(asked.length, 0);
  assert.ok(s.requests.every((q) => !(q.body as { tools?: unknown }).tools));
});

test("GPT keeps its own web_search tool on /responses", async () => {
  const s = await fakeServer([{ text: "晴" }]);
  const { svc, asked } = fakeService();
  await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: gpt, system: "sys", items: [{ type: "user", text: "天气" }], web: true }, () => {}, svc);
  await s.close();
  assert.equal(asked.length, 0);
  assert.ok(s.requests[0].path.endsWith("/responses"));
  assert.deepEqual((s.requests[0].body as { tools: { type: string }[] }).tools, [{ type: "web_search" }]);
});

test("a failed search is told to the model, which still answers", async () => {
  const s = await fakeServer([{ calls: [{ name: "web_search", args: { query: "x" } }] }, { text: "搜索失败了，按已知信息回答" }]);
  const svc: WebService = {
    search: async () => {
      throw new Error("余额不足");
    },
    read: async () => {
      throw new Error("no");
    },
  };
  const r = await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: deepseek, system: "sys", items: [{ type: "user", text: "x" }], web: true }, () => {}, svc);
  await s.close();
  const sent = (s.requests[1].body as { messages: { role: string; content: string }[] }).messages;
  assert.ok(sent.some((m) => m.role === "tool" && m.content.includes("搜索失败：余额不足")));
  assert.ok(r.items.some((i) => i.type === "assistant"));
});

test("stops after the call limit and asks for an answer", async () => {
  // Three rounds of two searches reach the limit; the model still asks for one more, then answers.
  const many = Array.from({ length: 3 }, (_, i) => ({ calls: [{ name: "web_search", args: { query: `q${i}` } }, { name: "web_search", args: { query: `r${i}` } }] }));
  const s = await fakeServer([...many, { calls: [{ name: "web_search", args: { query: "more" } }] }, { text: "根据已有信息：晴" }]);
  const { svc, asked } = fakeService();
  const r = await webTurn({ baseUrl: s.baseUrl, key: "k" }, { model: deepseek, system: "sys", items: [{ type: "user", text: "天气" }], web: true }, () => {}, svc);
  await s.close();
  assert.equal(asked.length, 6, "at most 6 searches / page reads per reply");
  assert.equal(r.searches, 6);
  assert.ok(s.requests.length <= 6, "at most 5 rounds plus one answer-only call");
  assert.ok(r.items.some((i) => i.type === "assistant" && i.text.includes("晴")));
});
