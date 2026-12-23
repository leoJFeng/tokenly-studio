// Live check of the platform client API with the stored device login (FTokenly docs/14):
// me, models, chat sync round trip (the chat is deleted again). Usage: node scripts/check-platform.mjs
import { loadLogin, platform } from "../packages/core/src/index.ts";

const l = loadLogin();
if (!l || l.method !== "device") throw new Error("需要先用 tokenly login（浏览器确认）登录");
const p = platform(l.site, l.key);
let failed = 0;
const check = (ok, label) => {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
};
const me = await p.me();
check(me.username && typeof me.balance_usd === "number", `me: ${me.username}, balance $${me.balance_usd.toFixed(2)}`);
const models = await p.models();
check(models.some((m) => m.id === "gpt-6.1-sol" && m.wire === "responses") && models.some((m) => m.wire === "chat"), `models: ${models.length}`);
const c = await p.createChat("Studio 同步测试", "deepseek-v4-flash");
await p.saveChat(c.id, "deepseek-v4-flash", "", [
  { role: "user", content: "你好" },
  { role: "assistant", content: "你好！", model: "deepseek-v4-flash" },
]);
const back = await p.getChat(c.id);
check(back.messages.length === 2 && back.messages[1].content === "你好！", "chat saved and read back");
check((await p.listChats()).some((x) => x.id === c.id), "listed in history (same list as the web Playground)");
await p.renameChat(c.id, "改名测试");
check((await p.getChat(c.id)).title === "改名测试", "renamed");
await p.deleteChat(c.id);
const gone = await p.getChat(c.id).then(
  () => false,
  (e) => e.status === 404,
);
check(gone, "deleted");
console.log(failed ? `${failed} failed` : "platform ok");
process.exit(failed ? 1 : 0);
