// Tool calls and results stay paired (docs/31): compaction with parallel calls, damaged saved sessions, repeated ids.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeServer, type ScriptedTurn } from "./fake-server.ts";

process.env.TOKENLY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tks-home-"));
const { Agent, BUILTIN_MODELS, cutIndex, pairToolItems } = await import("../src/index.ts");
type Item = import("../src/api.ts").Item;

const call = (id: string): Item => ({ type: "tool_call", id, name: "list_dir", args: "{}" });
const result = (id: string, output = "o"): Item => ({ type: "tool_result", id, output });
const user: Item = { type: "user", text: "x" };
const root = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-ws-")));

test("cutIndex keeps whole steps, whatever the number of parallel calls", () => {
  for (let par = 1; par <= 15; par++)
    for (const reasoning of [true, false])
      for (let keep = 1; keep <= 20; keep++) {
        const items: Item[] = [user];
        for (let s = 0; s < 6; s++) {
          if (reasoning) items.push({ type: "reasoning", raw: {} });
          for (let c = 0; c < par; c++) items.push(call(`${s}-${c}`));
          for (let c = 0; c < par; c++) items.push(result(`${s}-${c}`));
        }
        const kept = items.slice(cutIndex(items, keep));
        assert.deepEqual(pairToolItems(kept), kept, `par=${par} keep=${keep}`);
        assert.ok(kept.length >= Math.min(keep, items.length));
        if (reasoning && kept[0].type !== "user") assert.equal(kept[0].type, "reasoning");
      }
});

test("pairToolItems: valid unchanged, orphans dropped, missing results added in place, repeated ids by position", () => {
  const ok = [user, call("a"), call("b"), result("b"), result("a"), call("a"), result("a"), user];
  assert.deepEqual(pairToolItems(ok), ok);
  assert.deepEqual(pairToolItems([user, call("b"), result("a"), result("b")]), [user, call("b"), result("b")]);
  assert.deepEqual(pairToolItems([call("a"), call("b"), result("a"), user]), [call("a"), call("b"), result("a"), result("b", "（已中止）"), user]);
  // A result that ended up after a user message moves back to its step.
  assert.deepEqual(pairToolItems([call("a"), user, result("a", "late")]), [call("a"), result("a", "late"), user]);
  // The second step's result is not taken for the first one's.
  assert.deepEqual(pairToolItems([call("a"), user, call("a"), result("a", "2")]), [call("a"), result("a", "（已中止）"), user, call("a"), result("a", "2")]);
});

for (const model of ["gpt-6.1-sol", "deepseek-v4-flash"]) {
  test(`${model}: compaction in the middle of parallel calls, then the task goes on`, async (t) => {
    const catalog = BUILTIN_MODELS.map((m) => (m.id === model ? { ...m, context: 2000 } : m));
    const turns: ScriptedTurn[] = Array.from({ length: 10 }, (_, i) => ({ calls: [0, 1, 2, 3, 4].map((c) => ({ name: "search", args: { pattern: `x${i}-${c}` } })), usage: { input: 1600, output: 5 } }));
    const srv = await fakeServer([...turns, { text: "完成" }]);
    t.after(() => srv.close());
    let compacted = 0;
    const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "k" }, model, root: root(), mode: "auto", catalog, approve: async () => "yes", onEvent: (e) => void (e.type === "compacted" && compacted++) });
    assert.equal(await agent.send("x"), "完成");
    assert.ok(compacted >= 1);
  });

  test(`${model}: a session saved with an orphan result and an unanswered call works again`, async (t) => {
    const srv = await fakeServer([{ text: "好" }]);
    t.after(() => srv.close());
    const items: Item[] = [{ type: "summary", text: "s" }, call("b"), result("a"), result("b"), call("c")];
    const agent = new Agent({ client: { baseUrl: srv.baseUrl, key: "k" }, model, root: root(), mode: "auto", items, approve: async () => "yes", onEvent: () => {} });
    assert.equal(await agent.send("继续"), "好");
  });
}
