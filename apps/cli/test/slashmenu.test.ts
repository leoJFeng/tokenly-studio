// The "/" command menu of the interactive prompt (docs/03, 2026-11-26), driven through a real
// readline interface on in-memory streams with simulated keys.
import assert from "node:assert/strict";
import readline from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { attachSlashMenu, slashItems, type SlashCommand } from "../src/slashmenu.ts";

const commands: SlashCommand[] = [
  { name: "model", desc: "切换模型", choices: () => [{ value: "gpt-6.1-sol" }, { value: "deepseek-v4-flash" }, { value: "deepseek-v4-pro" }] },
  { name: "mode", desc: "权限", choices: () => [{ value: "read-only" }, { value: "ask" }, { value: "auto" }] },
  { name: "web", desc: "联网" },
  { name: "undo", desc: "撤销", arg: "optional", choices: () => [{ value: "all" }] },
  { name: "open", desc: "打开", arg: "required" },
  { name: "exit", desc: "退出" },
];

test("items: all commands on '/', narrowed as you type, choices after '/model '", () => {
  assert.equal(slashItems("/", commands).length, commands.length);
  assert.deepEqual(slashItems("/mo", commands).map((x) => x.fill), ["/model ", "/mode "]);
  assert.deepEqual(slashItems("/we", commands).map((x) => [x.fill, x.submit]), [["/web", true]]);
  assert.deepEqual(slashItems("/model deep", commands).map((x) => x.fill), ["/model deepseek-v4-flash", "/model deepseek-v4-pro"]);
  assert.deepEqual(slashItems("/model flash", commands).map((x) => x.fill), ["/model deepseek-v4-flash"]); // anywhere in the name
  assert.deepEqual(slashItems("/undo", commands).map((x) => [x.fill, x.submit]), [["/undo", true]]);
  assert.deepEqual(slashItems("/open", commands).map((x) => [x.fill, x.submit]), [["/open ", false]]);
  assert.equal(slashItems("/open 3", commands).length, 0);
  assert.equal(slashItems("hello /model", commands).length, 0);
  assert.equal(slashItems("/zzz", commands).length, 0);
});

function setup() {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (c) => (shown += c.toString()));
  const rl = readline.createInterface({ input, output, terminal: true, escapeCodeTimeout: 20 });
  attachSlashMenu(rl, () => commands);
  const next = () => new Promise<string>((res) => rl.question("› ", res));
  const type = (s: string) => input.write(s);
  return { rl, next, type, shown: () => shown, reset: () => (shown = "") };
}
const UP = "\x1b[A", DOWN = "\x1b[B", TAB = "\t", ENTER = "\r", ESC = "\x1b";
const tickle = () => new Promise((r) => setTimeout(r, 60));

test("typing '/' shows the menu; Enter takes the highlighted command", async () => {
  const t = setup();
  const p = t.next();
  t.type("/");
  await tickle();
  assert.match(t.shown(), /\/model/);
  assert.match(t.shown(), /切换模型/);
  t.type("we");
  t.type(ENTER);
  assert.equal(await p, "/web");
  t.rl.close();
});

test("↓ then Enter on a command with choices opens its choices; Enter picks one", async () => {
  const t = setup();
  const p = t.next();
  t.type("/mo");
  t.type(DOWN); // /mode
  t.type(ENTER); // → "/mode " and its choices
  await tickle();
  t.reset();
  t.type(DOWN); // ask
  await tickle();
  assert.match(t.shown(), /› ask/);
  t.type(ENTER);
  assert.equal(await p, "/mode ask");
  t.rl.close();
});

test("Tab completes, the choices narrow as you type, Enter submits", async () => {
  const t = setup();
  const p = t.next();
  t.type("/mod");
  t.type(TAB); // "/model "
  t.type("pro");
  t.type(ENTER);
  assert.equal(await p, "/model deepseek-v4-pro");
  t.rl.close();
});

test("a full command typed out is sent as is; ↑ wraps to the last item", async () => {
  const t = setup();
  let p = t.next();
  t.type("/undo");
  t.type(ENTER);
  assert.equal(await p, "/undo");
  p = t.next();
  t.type("/");
  t.type(UP); // wraps to /exit
  t.type(ENTER);
  assert.equal(await p, "/exit");
  t.rl.close();
});

test("Esc closes the menu: Enter then sends what was typed; plain text is untouched", async () => {
  const t = setup();
  let p = t.next();
  t.type("/mo");
  t.type(ESC);
  await tickle();
  t.type(ENTER);
  assert.equal(await p, "/mo");
  p = t.next();
  t.type("给 utils 加测试");
  t.type(ENTER);
  assert.equal(await p, "给 utils 加测试");
  t.rl.close();
});

test("a command that needs an argument waits for it", async () => {
  const t = setup();
  const p = t.next();
  t.type("/op");
  t.type(ENTER); // → "/open "
  t.type("2");
  t.type(ENTER);
  assert.equal(await p, "/open 2");
  t.rl.close();
});
