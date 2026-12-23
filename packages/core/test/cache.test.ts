// Prompt caching (docs/16 §6): the session's cache key, Anthropic cache marks, a fixed system prompt,
// shorter command output, and the compaction cap. A local fake server; no spend.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Agent, BUILTIN_MODELS, runTurn } from "../src/index.ts";
import type { ModelInfo } from "../src/models.ts";
import { COMMAND_HEAD, COMMAND_TAIL, truncateCommand } from "../src/tools.ts";
import { fakeServer } from "./fake-server.ts";

/** Records request bodies; answers 400 naming `reject` while a body contains that text, otherwise a short reply. */
async function serve(reject?: string) {
  const bodies: Record<string, unknown>[] = [];
  const srv = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    bodies.push(JSON.parse(raw));
    if (reject && raw.includes(reject)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: `Unrecognized request argument supplied: ${reject}` } }));
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (req.url?.endsWith("/messages")) {
      send({ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } });
      send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } });
      send({ type: "content_block_stop", index: 0 });
      send({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
    } else if (req.url?.endsWith("/responses")) {
      send({ type: "response.completed", response: { usage: { input_tokens: 5, output_tokens: 1 } } });
    } else {
      send({ choices: [{ delta: { content: "好" } }] });
      send({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 1 } });
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { bodies, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1`, close: () => srv.close() };
}

const chatModel = () => ({ ...BUILTIN_MODELS.find((x) => x.wire === "chat")! });
const responsesModel = () => ({ ...BUILTIN_MODELS.find((x) => x.wire === "responses")! });
const user = [{ type: "user" as const, text: "q" }];

test("Tokenly requests carry the session's cache key; own providers' do not", async () => {
  const s = await serve();
  await runTurn({ baseUrl: s.base, key: "k" }, { model: chatModel(), system: "s", items: user, cacheKey: "sess-1" }, () => {});
  await runTurn({ baseUrl: s.base, key: "k" }, { model: responsesModel(), system: "s", items: user, cacheKey: "sess-1" }, () => {});
  const own: ModelInfo = { ...chatModel(), id: "p1::x", provider: { id: "p1", name: "千问" } as ModelInfo["provider"] };
  await runTurn({ baseUrl: s.base, key: "k", provider: "千问" }, { model: own, system: "s", items: user, cacheKey: "sess-1" }, () => {});
  assert.equal(s.bodies[0].prompt_cache_key, "sess-1");
  assert.equal(s.bodies[1].prompt_cache_key, "sess-1");
  assert.equal(s.bodies[2].prompt_cache_key, undefined);
  s.close();
});

test("an upstream that rejects the cache key gets the request again without it", async () => {
  const s = await serve("prompt_cache_key");
  const r = await runTurn({ baseUrl: s.base, key: "k" }, { model: chatModel(), system: "s", items: user, cacheKey: "sess-1" }, () => {});
  assert.equal(s.bodies.length, 2);
  assert.equal(s.bodies[1].prompt_cache_key, undefined);
  assert.equal(r.items.find((i) => i.type === "assistant")?.type, "assistant");
  s.close();
});

test("Anthropic requests mark the system prompt and the newest block for caching; dropped when refused", async () => {
  const m: ModelInfo = { ...chatModel(), id: "p2::claude", wire: "anthropic", provider: { id: "p2", name: "Anthropic" } as ModelInfo["provider"] };
  const items = [
    { type: "user" as const, text: "改一下" },
    { type: "tool_call" as const, id: "t1", name: "read_file", args: '{"path":"a.ts"}' },
    { type: "tool_result" as const, id: "t1", output: "内容" },
  ];
  const s = await serve();
  const r = await runTurn({ baseUrl: s.base, key: "k", provider: "Anthropic" }, { model: m, system: "sys", items }, () => {});
  const b = s.bodies[0] as { system: { text: string; cache_control?: unknown }[]; messages: { content: Record<string, unknown>[] }[] };
  assert.deepEqual(b.system, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
  const last = b.messages.at(-1)!.content.at(-1)!;
  assert.equal(last.type, "tool_result");
  assert.deepEqual(last.cache_control, { type: "ephemeral" });
  assert.equal(JSON.stringify(b.messages).split("cache_control").length - 1, 1, "only the newest block");
  assert.deepEqual(r.usage, { input: 100, cached: 90, output: 1 });
  s.close();

  const s2 = await serve("cache_control");
  await runTurn({ baseUrl: s2.base, key: "k", provider: "Anthropic" }, { model: m, system: "sys", items }, () => {});
  assert.equal(s2.bodies.length, 2);
  assert.equal(s2.bodies[1].system, "sys");
  assert.ok(!JSON.stringify(s2.bodies[1]).includes("cache_control"));
  s2.close();
});

test("long command output keeps its start and more of its end", () => {
  const long = "开头" + "x".repeat(50_000) + "最后的错误";
  const t = truncateCommand(long);
  assert.ok(t.startsWith("开头"));
  assert.ok(t.endsWith("最后的错误"));
  assert.ok(t.length < COMMAND_HEAD + COMMAND_TAIL + 200);
  assert.match(t, /中间省略 \d+ 个字符/);
  assert.equal(truncateCommand("短"), "短");
});

test("the agent keeps one system prompt and cache key for the session", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tk-cache-"));
  const srv = await fakeServer([
    { text: "一", usage: { input: 1000, output: 5 } },
    { text: "二", usage: { input: 1100, output: 5 } },
    { text: "三", usage: { input: 1200, output: 5 } },
  ]);
  const m = { ...chatModel(), id: "big", context: 1_000_000 };
  const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "k" }, catalog: [m], model: "big", root, mode: "auto", web: false, cacheKey: "sess-9", approve: async () => "yes", onEvent: () => {} });
  await agent.send("第一句");
  fs.writeFileSync(path.join(root, "AGENTS.md"), "新加的说明"); // notes edited mid-session: not picked up until settings change
  await agent.send("第二句");
  const sys = (i: number) => (srv.requests[i].body.messages as { content: string }[])[0].content;
  assert.equal(sys(0), sys(1));
  assert.equal(srv.requests[1].body.prompt_cache_key, "sess-9");
  agent.setMode("ask"); // a setting the prompt describes: rebuilt
  await agent.send("第三句");
  assert.notEqual(sys(2), sys(1));
  assert.match(sys(2), /新加的说明/);
  await srv.close();
  fs.rmSync(root, { recursive: true, force: true });
});
