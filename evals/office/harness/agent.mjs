// One office task for one model, run with the product code (packages/office: OfficeAgent in a
// NodeSandbox). The harness only provides the task's files, answers ask_user by the task's rules, and
// records everything in the run folder for check.py.
import fs from "node:fs";
import path from "node:path";
import { OfficeAgent, PROMPT_VERSION } from "../../../packages/office/src/index.ts";
import { NodeSandbox } from "../../../packages/office/src/node-sandbox.ts";

export { PROMPT_VERSION };

function collect(dir, prefix) {
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) Object.assign(out, collect(p, `${prefix}/${e.name}`));
    else out[`${prefix}/${e.name}`] = new Uint8Array(fs.readFileSync(p));
  }
  return out;
}

/** The task's files as {sandbox path: bytes} under /work/in. */
export function taskFiles(taskDir, task) {
  const base = path.join(taskDir, "..", task.files_from ?? task.id, task.files_dir ?? "files");
  const files = {};
  for (const f of task.files) {
    const p = path.join(base, f);
    if (fs.statSync(p).isDirectory()) Object.assign(files, collect(p, `/work/in/${f}`));
    else files[`/work/in/${f}`] = new Uint8Array(fs.readFileSync(p));
  }
  return files;
}

const HASH = "import hashlib, os\nfor root, _, fs_ in sorted(os.walk('/work/in')):\n    for f in sorted(fs_):\n        p = os.path.join(root, f)\n        print(p, hashlib.sha256(open(p, 'rb').read()).hexdigest())";

/** variant: "product" (default), "no-overview", "no-guard" (to measure what each part brings). */
export async function runTask({ task, taskDir, model, client, runDir, variant = "product" }) {
  const t0 = Date.now();
  fs.mkdirSync(runDir, { recursive: true });
  const log = { task: task.id, model: model.id, variant, prompt: PROMPT_VERSION, steps: 0, python: 0, pythonErrors: 0, timeouts: 0, asked: [], reports: 0, usd: 0, seconds: 0, guard: [], error: null };
  let box, agent;
  let answer = "";
  try {
    box = await NodeSandbox.start(taskFiles(taskDir, task));
    log.startMs = box.startMs;
    const before = (await box.run(HASH, { fresh: true })).out;
    agent = new OfficeAgent({
      client,
      model,
      sandbox: box,
      overview: variant !== "no-overview",
      guard: variant !== "no-guard",
      ask: async ({ question, options }) => {
        const q = `${question}${options ? ` [${options.join(" / ")}]` : ""}`;
        const rule = (task.ask ?? []).find((a) => a.if.some((w) => q.includes(w)));
        return rule ? rule.reply : task.ask_default;
      },
    });
    answer = await agent.send(task.prompt);
    if (task.answer) await agent.send(task.answer);
    log.inputsUnchanged = (await box.run(HASH, { fresh: true })).out === before;
    const out = await box.files("/work/out");
    fs.mkdirSync(path.join(runDir, "outputs"), { recursive: true });
    for (const [p, bytes] of Object.entries(out)) {
      const rel = p.replace("/work/out/", "");
      const dest = path.join(runDir, rel === "result.json" ? "result.json" : path.join("outputs", rel));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, Buffer.from(bytes));
    }
  } catch (e) {
    log.error = String(e?.stack ?? e).slice(0, 2000);
  } finally {
    if (agent) {
      Object.assign(log, { steps: agent.steps, python: agent.python, pythonErrors: agent.pythonErrors, timeouts: agent.timeouts, asked: agent.asked, reports: agent.reports, usd: agent.usd, guard: agent.guardLog });
      agent.specs.forEach((s, i) => fs.writeFileSync(path.join(runDir, `spec-${i + 1}.json`), JSON.stringify(s, null, 1)));
      if (agent.overviewText) fs.writeFileSync(path.join(runDir, "overview.txt"), agent.overviewText);
      fs.writeFileSync(path.join(runDir, "transcript.json"), JSON.stringify(agent.items, null, 1));
    }
    log.restarts = box?.restarts ?? 0;
    await box?.close();
    log.seconds = Math.round((Date.now() - t0) / 1000);
    fs.writeFileSync(path.join(runDir, "answer.md"), answer);
    fs.writeFileSync(path.join(runDir, "asked.json"), JSON.stringify(log.asked, null, 1));
    fs.writeFileSync(path.join(runDir, "metrics.json"), JSON.stringify(log, null, 1));
  }
  return log;
}
