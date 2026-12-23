// Office evaluation (docs/06 C8 #7): runs every task for each model, checks the results against the
// right answers, and writes a scorecard. A task passes when all its critical checks pass.
// Usage: node --experimental-transform-types --no-warnings evals/office/run.mjs --models gpt-6.1-terra,deepseek-v4-flash [--tasks a,b] [--parallel 3]
// Needs: packages/office/pyodide-dist (npm run build:python -w @tokenly-studio/office); host Python
// with pandas + openpyxl for the checks; the local New API of FTokenly (a throwaway key is made and deleted).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROMPT_VERSION, runTask } from "./harness/agent.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const MODELS = arg("models", "gpt-6.1-terra").split(",");
const allTasks = fs.readdirSync(path.join(here, "tasks")).filter((d) => fs.existsSync(path.join(here, "tasks", d, "task.json"))).sort();
const TASKS = arg("tasks", allTasks.join(",")).split(",");
const PARALLEL = Number(arg("parallel", "3"));
// product (default) | no-overview | no-guard: to measure what each part of the product brings.
const VARIANT = arg("variant", "product");
const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 16).replace(/[-:T]/g, "").replace(/^(\d{8})/, "$1-");
const runRoot = path.join(here, "runs", `${stamp}-${VARIANT}`);

const env = {};
for (const l of fs.readFileSync(path.resolve(here, "../../../FTokenly/.env"), "utf8").split(/\r?\n/)) {
  const m = /^([A-Z_0-9]+)=(.*)$/.exec(l);
  if (m) env[m[1]] = m[2].trim();
}
const catalog = JSON.parse(fs.readFileSync(path.resolve(here, "../../../FTokenly/config/models.json"), "utf8")).models;
const modelInfo = (id) => {
  const m = catalog.find((x) => x.id === id);
  if (!m) throw new Error(`unknown model ${id}`);
  return { id, name: m.name ?? id, wire: id.startsWith("gpt-") ? "responses" : "chat", context: m.context, price: { in: m.std[0], cached: m.std[1], out: m.std[3] } };
};

// Big generated inputs are not committed: make them when missing.
for (const t of TASKS) {
  const task = JSON.parse(fs.readFileSync(path.join(here, "tasks", t, "task.json"), "utf8"));
  if (task.files_dir && !fs.existsSync(path.join(here, "tasks", t, task.files_dir))) {
    console.log(`generating ${t} …`);
    execFileSync("python", [path.join(here, "tasks", t, "make.py")], { stdio: "inherit", env: { ...process.env, PYTHONIOENCODING: "utf8" } });
  }
}

const NA = env.NEWAPI_URL;
const na = async (method, p, H, body) => (await (await fetch(NA + p, { method, headers: H, body: body && JSON.stringify(body) })).json());
const a = (await na("POST", "/api/user/login", { "Content-Type": "application/json" }, { username: env.ADMIN_USERNAME, password: env.ADMIN_PASSWORD })).data;
if (!a) throw new Error("admin login failed (rate limited? try again in a few minutes)");
const H = { "Content-Type": "application/json", Authorization: `Bearer ${a.access_token}`, "New-Api-User": String(a.user.id) };
const keyName = "officeeval" + Date.now().toString(36).slice(-5);
await na("POST", "/api/token/", H, { name: keyName, remain_quota: 0, unlimited_quota: true, expired_time: -1 });
const tok = (await na("GET", "/api/token/?p=1&size=100", H)).data.items.find((t) => t.name === keyName);
const client = { baseUrl: `${NA}/v1`, key: "sk-" + (await na("POST", `/api/token/${tok.id}/key`, H)).data.key.replace(/^sk-/, "") };

function check(taskId, runDir) {
  const py = (script, ...args) => {
    try {
      return JSON.parse(execFileSync("python", [script, ...args], { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf8" } }).trim().split("\n").pop()).checks;
    } catch (e) {
      return [{ ok: false, label: `检查脚本出错：${String(e.stderr || e.message).slice(-300)}`, critical: true }];
    }
  };
  return [...py(path.join(here, "lib", "outputs_check.py"), runDir, path.join(here, "tasks", taskId, "task.json")), ...py(path.join(here, "tasks", taskId, "check.py"), runDir)];
}

const results = [];
try {
  const jobs = MODELS.flatMap((m) => TASKS.map((t) => ({ model: m, task: t })));
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { model, task: id } = jobs[next++];
      const taskDir = path.join(here, "tasks", id);
      const task = JSON.parse(fs.readFileSync(path.join(taskDir, "task.json"), "utf8"));
      const runDir = path.join(runRoot, model, id);
      const log = await runTask({ task, taskDir, model: modelInfo(model), client, runDir, variant: VARIANT });
      const checks = check(id, runDir);
      const pass = checks.filter((c) => c.critical).every((c) => c.ok);
      results.push({ ...log, title: task.title, category: task.category, pass, checks });
      fs.writeFileSync(path.join(runDir, "checks.json"), JSON.stringify(checks, null, 1));
      console.log(`${pass ? "PASS" : "FAIL"}  ${model.padEnd(18)} ${id.padEnd(18)} $${log.usd.toFixed(3)} ${log.seconds}s${log.error ? "  ERROR " + log.error.split("\n")[0] : ""}`);
      for (const c of checks.filter((c) => !c.ok)) console.log(`        ${c.critical ? "✗" : "△"} ${c.label}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, jobs.length) }, worker));
} finally {
  await na("DELETE", `/api/token/${tok.id}`, H);
  if (a.session?.sid) await na("DELETE", `/api/user/sessions/${a.session.sid}`, H);
}

// ── Scorecard ──
fs.mkdirSync(runRoot, { recursive: true });
fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify({ prompt: PROMPT_VERSION, results }, null, 1));
const lines = [`# 办公评测成绩单 ${stamp}（${VARIANT}）`, "", `提示词：${PROMPT_VERSION}；任务 ${TASKS.length} 个；「✓」= 关键检查全部通过。`, ""];
lines.push(`| 模型 | 通过 | 检查项 | 费用 | 用时 |`, `|---|---|---|---|---|`);
for (const m of MODELS) {
  const rs = results.filter((r) => r.model === m);
  const all = rs.flatMap((r) => r.checks);
  lines.push(`| ${m} | **${rs.filter((r) => r.pass).length} / ${rs.length}** | ${all.filter((c) => c.ok).length} / ${all.length} | $${rs.reduce((s, r) => s + r.usd, 0).toFixed(2)} | ${Math.round(rs.reduce((s, r) => s + r.seconds, 0) / 60)} 分钟 |`);
}
lines.push("", `| 任务 | 考什么 | ${MODELS.join(" | ")} |`, `|---|---|${MODELS.map(() => "---").join("|")}|`);
for (const t of TASKS) {
  const task = JSON.parse(fs.readFileSync(path.join(here, "tasks", t, "task.json"), "utf8"));
  const cells = MODELS.map((m) => {
    const r = results.find((x) => x.model === m && x.task === t);
    if (!r) return "—";
    const bad = r.checks.filter((c) => !c.ok && c.critical).map((c) => c.label.split("（")[0]);
    return r.pass ? `✓ $${r.usd.toFixed(3)}` : `✗ ${bad.slice(0, 2).join("；")}`;
  });
  lines.push(`| ${task.title} | ${task.tests} | ${cells.join(" | ")} |`);
}
lines.push("", "每个任务的过程、产出和检查明细在同名文件夹里（transcript.json、outputs/、checks.json）。");
fs.writeFileSync(path.join(runRoot, "scorecard.md"), lines.join("\n") + "\n");
console.log(`\n${path.join(runRoot, "scorecard.md")}`);
