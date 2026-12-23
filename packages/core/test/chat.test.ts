// 对话：versions after editing / regenerating, and replies cut at the output limit (docs/14). No spend.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { branchInfo, fork, MAX_BRANCHES, switchBranch } from "../src/branches.ts";
import type { ChatMessage } from "../src/platform.ts";

const u = (content: string): ChatMessage => ({ role: "user", content });
const a = (content: string): ChatMessage => ({ role: "assistant", content });
const texts = (l: ChatMessage[]) => l.map((m) => m.content);

test("regenerate keeps the old answer; switching shows either", () => {
  const start = [u("Q1"), a("A1"), u("Q2"), a("A2")];
  // regenerate A2 = new version at Q2 with the same text
  const forked = fork(start, 2, "Q2");
  assert.deepEqual(texts(forked), ["Q1", "A1", "Q2"]);
  const answered = [...forked, a("A2b")];
  assert.deepEqual(branchInfo(answered, 2), { index: 1, count: 2 });
  assert.equal(branchInfo(answered, 0), null);
  const back = switchBranch(answered, 2, 0);
  assert.deepEqual(texts(back), ["Q1", "A1", "Q2", "A2"]);
  assert.deepEqual(branchInfo(back, 2), { index: 0, count: 2 });
  assert.deepEqual(texts(switchBranch(back, 2, 1)), ["Q1", "A1", "Q2", "A2b"]);
  // only the shown head carries the versions
  assert.equal(back[2].branches?.[0][0].branches, undefined);
});

test("editing an early question keeps the later conversation and its own versions", () => {
  let l = [u("Q1"), a("A1"), u("Q2"), a("A2")];
  l = [...fork(l, 2, "Q2"), a("A2b")]; // versions at Q2
  l = [...fork(l, 0, "Q1 改"), a("A1'")]; // edit Q1
  assert.deepEqual(texts(l), ["Q1 改", "A1'"]);
  const old = switchBranch(l, 0, 0);
  assert.deepEqual(texts(old), ["Q1", "A1", "Q2", "A2b"]);
  assert.deepEqual(branchInfo(old, 2), { index: 1, count: 2 }, "the nested versions came back");
  assert.deepEqual(texts(switchBranch(old, 2, 0)), ["Q1", "A1", "Q2", "A2"]);
});

test("at most MAX_BRANCHES versions; out-of-range switches do nothing", () => {
  let l = [u("Q"), a("A0")];
  for (let k = 1; k <= MAX_BRANCHES + 3; k++) l = [...fork(l, 0, "Q"), a(`A${k}`)];
  assert.equal(branchInfo(l, 0)?.count, MAX_BRANCHES);
  assert.equal(l[1].content, `A${MAX_BRANCHES + 3}`);
  assert.equal(switchBranch(l, 0, 99), l);
});

/** A chat-completions stream ending with `finish`. */
async function serve(finish: string) {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "半句" } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1` };
}

test("a reply cut at the output limit is marked truncated", async () => {
  const { runTurn, BUILTIN_MODELS } = await import("../src/index.ts");
  const m = { ...BUILTIN_MODELS.find((x) => x.wire === "chat")! };
  for (const [finish, want] of [["length", true], ["stop", undefined]] as const) {
    const { srv, base } = await serve(finish);
    const r = await runTurn({ baseUrl: base, key: "k" }, { model: m, system: "s", items: [{ type: "user", text: "q" }] }, () => {});
    assert.equal(r.truncated, want, finish);
    srv.close();
  }
});
