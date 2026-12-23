// Re-runs the checks on an existing run (after fixing a check.py) and rewrites its scorecard, without
// calling any model. Usage: node evals/office/recheck.mjs evals/office/runs/<run>
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const runRoot = path.resolve(process.argv[2]);
const data = JSON.parse(fs.readFileSync(path.join(runRoot, "results.json"), "utf8"));
const py = (script, ...args) => {
  try {
    return JSON.parse(execFileSync("python", [script, ...args], { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf8" } }).trim().split("\n").pop()).checks;
  } catch (e) {
    return [{ ok: false, label: `检查脚本出错：${String(e.stderr || e.message).slice(-300)}`, critical: true }];
  }
};
for (const r of data.results) {
  const runDir = path.join(runRoot, r.model, r.task);
  r.checks = [...py(path.join(here, "lib", "outputs_check.py"), runDir, path.join(here, "tasks", r.task, "task.json")), ...py(path.join(here, "tasks", r.task, "check.py"), runDir)];
  r.pass = r.checks.filter((c) => c.critical).every((c) => c.ok);
  fs.writeFileSync(path.join(runDir, "checks.json"), JSON.stringify(r.checks, null, 1));
}
fs.writeFileSync(path.join(runRoot, "results.json"), JSON.stringify(data, null, 1));

const models = [...new Set(data.results.map((r) => r.model))];
const tasks = [...new Set(data.results.map((r) => r.task))].sort();
const name = path.basename(runRoot);
const lines = [`# 办公评测成绩单 ${name}`, "", `提示词：${data.prompt}；任务 ${tasks.length} 个；「✓」= 关键检查全部通过。（已按最新核对脚本重新核对）`, ""];
lines.push(`| 模型 | 通过 | 检查项 | 费用 | 用时 |`, `|---|---|---|---|---|`);
for (const m of models) {
  const rs = data.results.filter((r) => r.model === m);
  const all = rs.flatMap((r) => r.checks);
  lines.push(`| ${m} | **${rs.filter((r) => r.pass).length} / ${rs.length}** | ${all.filter((c) => c.ok).length} / ${all.length} | $${rs.reduce((s, r) => s + r.usd, 0).toFixed(2)} | ${Math.round(rs.reduce((s, r) => s + r.seconds, 0) / 60)} 分钟 |`);
}
lines.push("", `| 任务 | 考什么 | ${models.join(" | ")} |`, `|---|---|${models.map(() => "---").join("|")}|`);
for (const t of tasks) {
  const task = JSON.parse(fs.readFileSync(path.join(here, "tasks", t, "task.json"), "utf8"));
  const cells = models.map((m) => {
    const r = data.results.find((x) => x.model === m && x.task === t);
    if (!r) return "—";
    const bad = r.checks.filter((c) => !c.ok && c.critical).map((c) => c.label.split("（")[0]);
    return r.pass ? `✓ $${r.usd.toFixed(3)}` : `✗ ${bad.slice(0, 2).join("；")}`;
  });
  lines.push(`| ${task.title} | ${task.tests} | ${cells.join(" | ")} |`);
}
fs.writeFileSync(path.join(runRoot, "scorecard.md"), lines.join("\n") + "\n");
console.log(lines.slice(4, 4 + 2 + models.length).join("\n"));
