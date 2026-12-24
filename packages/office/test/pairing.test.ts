// A task that breaks off between two tool calls of one step can be continued (docs/31). No sandbox needed.
import assert from "node:assert/strict";
import test from "node:test";
import { modelInfo } from "@tokenly-studio/core";
import { fakeServer } from "../../core/test/fake-server.ts";
import { OfficeAgent, type OfficeAgentOptions } from "../src/index.ts";

for (const model of ["gpt-6.1-sol", "deepseek-v4-flash"])
  test(`${model}: continuing after a step that failed midway`, async () => {
    const remember = (fact: string) => ({ name: "remember", args: { fact } });
    const srv = await fakeServer([{ calls: [remember("一"), remember("二")] }, { text: "好" }]);
    const agent = new OfficeAgent({
      client: { baseUrl: srv.baseUrl, key: "k" },
      model: modelInfo(model),
      sandbox: {} as OfficeAgentOptions["sandbox"],
      ask: async () => "",
      overview: false,
      recheck: false,
      remember: (f) => {
        if (f === "二") throw new Error("磁盘已满");
      },
    });
    try {
      await assert.rejects(agent.send("记住"), /磁盘已满/);
      assert.equal(await agent.send("继续"), "好");
    } finally {
      await srv.close();
    }
  });
