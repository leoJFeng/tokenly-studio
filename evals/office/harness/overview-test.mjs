// Prints the file overview (packages/office/python/tokenly_office.py) the model gets for each task.
// Usage: node --experimental-transform-types --no-warnings evals/office/harness/overview-test.mjs [task…]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { NodeSandbox } from "../../../packages/office/src/node-sandbox.ts";
import { taskFiles } from "./agent.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tasksDir = path.join(here, "..", "tasks");
const only = process.argv.slice(2);
for (const id of fs.readdirSync(tasksDir).sort()) {
  if (only.length && !only.includes(id)) continue;
  const taskDir = path.join(tasksDir, id);
  const task = JSON.parse(fs.readFileSync(path.join(taskDir, "task.json"), "utf8"));
  const box = await NodeSandbox.start(taskFiles(taskDir, task));
  const t = performance.now();
  const r = await box.run("import tokenly_office\nprint(tokenly_office.overview())", { fresh: true });
  console.log(`\n════ ${id}  (${Math.round(performance.now() - t)} ms)\n${r.out}${r.error ?? ""}`);
  await box.close();
}
