// A fake Tokenly API for tests: replays scripted turns as /responses or /chat/completions SSE streams
// and records every request body. Costs nothing.
import http from "node:http";
import type { AddressInfo } from "node:net";

export type ScriptedTurn = { text?: string; calls?: { name: string; args: Record<string, unknown> }[]; usage?: { input: number; cached?: number; output: number }; /** stopped at the output limit */ cut?: boolean; /** the connection breaks after part of the text (or before any answer: "start") */ drop?: true | "start" };

/** `summaries`: what compaction requests get, in order (then a normal summary). */
export async function fakeServer(turns: ScriptedTurn[], summaries: string[] = []) {
  const requests: { path: string; body: Record<string, unknown>; headers: http.IncomingHttpHeaders }[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    requests.push({ path: req.url ?? "", body, headers: req.headers });
    const bad = unpaired(body);
    if (bad) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return void res.end(JSON.stringify({ error: { message: bad } }));
    }
    // Compaction requests (cheap model + summary prompt) are answered out of band.
    const isSummary = String(body.instructions ?? body.messages?.[0]?.content ?? "").startsWith("You write summaries of coding sessions");
    const t = isSummary ? { text: summaries.shift() ?? "摘要：用户在修 add 函数的 bug，已改 src/add.ts，下一步跑测试确认。", usage: { input: 500, output: 50 } } : (turns[n++] ?? { text: "（脚本已用完）" });
    const u = t.usage ?? { input: 100, cached: 0, output: 10 };
    if (t.drop === "start") return req.socket.destroy();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    if (t.drop) {
      send({ choices: [{ delta: { content: "写到一半" } }] });
      send({ type: "response.output_text.delta", delta: "写到一半" });
      setTimeout(() => req.socket.destroy(), 50);
      return;
    }
    if (req.url?.endsWith("/responses")) {
      if (t.text) {
        for (const part of chunk(t.text)) send({ type: "response.output_text.delta", delta: part });
        send({ type: "response.output_item.done", item: { type: "message", role: "assistant", content: [{ type: "output_text", text: t.text }] } });
      }
      for (const [i, c] of (t.calls ?? []).entries())
        send({ type: "response.output_item.done", item: { type: "function_call", call_id: `call_${n}_${i}`, name: c.name, arguments: JSON.stringify(c.args) } });
      send({ type: "response.completed", response: { usage: { input_tokens: u.input, input_tokens_details: { cached_tokens: u.cached ?? 0 }, output_tokens: u.output } } });
    } else {
      for (const part of chunk(t.text ?? "")) send({ choices: [{ delta: { content: part } }] });
      for (const [i, c] of (t.calls ?? []).entries()) {
        // Arguments arrive in pieces, as real providers stream them.
        const args = JSON.stringify(c.args);
        send({ choices: [{ delta: { tool_calls: [{ index: i, id: `call_${n}_${i}`, function: { name: c.name, arguments: args.slice(0, 5) } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: args.slice(5) } }] } }] });
      }
      if (t.cut) send({ choices: [{ delta: {}, finish_reason: "length" }] });
      send({ choices: [], usage: { prompt_tokens: u.input, prompt_tokens_details: { cached_tokens: u.cached ?? 0 }, completion_tokens: u.output } });
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** What the real APIs answer 400 to: a tool result without its call before it, or a call without a result. */
function unpaired(body: { input?: { type?: string; call_id?: string }[]; messages?: { role: string; tool_calls?: { id: string }[]; tool_call_id?: string }[] }) {
  const open = new Set<string>();
  const result = (id = "") => (open.delete(id) ? "" : `No tool call found for function call output with call_id ${id}.`);
  for (const i of Array.isArray(body.input) ? body.input : []) {
    if (i.type === "function_call") open.add(i.call_id!);
    else if (i.type === "function_call_output") {
      const e = result(i.call_id);
      if (e) return e;
    }
  }
  for (const m of body.messages ?? []) {
    if (m.role === "tool") {
      const e = result(m.tool_call_id);
      if (e) return e;
    } else if (open.size) break;
    for (const c of m.tool_calls ?? []) open.add(c.id);
  }
  return open.size ? `No tool output found for function call ${[...open][0]}.` : "";
}

function chunk(s: string) {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 4) out.push(s.slice(i, i + 4));
  return out;
}
