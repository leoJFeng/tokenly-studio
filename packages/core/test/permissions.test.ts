// docs/20: 全权 and the wider 自动, undo for commands (workspace snapshots), deletes to the Recycle Bin, 对外操作 with
// 「推回去」 for a git push. Against a fake model server and local git repositories — no spend, nothing remote.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeServer, type ScriptedTurn } from "./fake-server.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-home-"));
process.env.TOKENLY_HOME = home;
const core = await import("../src/index.ts");
const { Agent } = core;
const win = process.platform === "win32";

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-perm-")));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "a.js"), "a\n");
  fs.writeFileSync(path.join(root, "src", "b.js"), "b\n");
  return root;
}
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

async function run(turns: ScriptedTurn[], o: { mode: "read-only" | "ask" | "auto" | "full"; text?: string; root?: string; snapshots?: boolean; answer?: "yes" | "no" }) {
  const srv = await fakeServer(turns);
  const root = o.root ?? project();
  const asked: { description: string; reason?: string }[] = [];
  const ends: { tool: string; output: string; denied?: boolean }[] = [];
  const external: unknown[] = [];
  const agent = new Agent({
    client: { baseUrl: srv.baseUrl, key: "sk-test" },
    model: "gpt-6.1-sol",
    root,
    mode: o.mode,
    snapshotDir: o.snapshots ? path.join(home, "snapshots", path.basename(root)) : undefined,
    approve: async (r) => (asked.push(r), o.answer ?? "no"),
    onEvent: (e) => {
      if (e.type === "tool_end") ends.push(e);
      if (e.type === "external") external.push(e.op);
    },
  });
  await agent.send(o.text ?? "整理一下");
  await srv.close();
  return { agent, root, asked, ends, external };
}
const cmd = (command: string) => ({ calls: [{ name: "run_command", args: { command } }] });

test("全权: deletes, git rewrites, global installs and pushes run without a question; the floor is refused", async () => {
  const r = await run([cmd("git reset --hard"), cmd("npm install -g --help"), cmd(win ? "Remove-Item -Recurse -Force C:\\" : "rm -rf /"), { text: "ok" }], { mode: "full" });
  assert.equal(r.asked.length, 0);
  const floor = r.ends.find((e) => /Studio 不会执行/.test(e.output));
  assert.ok(floor?.denied, JSON.stringify(r.ends));
});

test("全权: after reading the web, sending out asks once per message (the 2nd floor)", async () => {
  const srv = await fakeServer([
    { calls: [{ name: "web_search", args: { query: "x" } }] },
    cmd("git push origin main"),
    cmd("git push origin dev"),
    { text: "ok" },
  ]);
  const asked: { reason?: string }[] = [];
  const agent = new Agent({
    client: { baseUrl: srv.baseUrl, key: "sk-test" },
    model: "deepseek-v4-flash",
    root: project(),
    mode: "full",
    web: true,
    webService: { search: async () => [], read: async () => ({ url: "", title: "", text: "" }) } as never,
    approve: async (r) => (asked.push(r), "yes"),
    onEvent: () => {},
  });
  await agent.send("查一下然后推送");
  await srv.close();
  assert.equal(asked.length, 1, JSON.stringify(asked));
  assert.match(asked[0].reason ?? "", /读过网页/);
});

test("自动: push asks unless this message asked for it; local deletes and git rewrites do not ask", async () => {
  const no = await run([cmd("git push origin main"), cmd("rm -rf build"), cmd("git clean -fdx -n"), { text: "ok" }], { mode: "auto", text: "修一下登录页" });
  assert.equal(no.asked.length, 1);
  assert.match(no.asked[0].reason ?? "", /没有提到部署或推送/);
  const yes = await run([cmd("git push origin main"), { text: "ok" }], { mode: "auto", text: "改完提交并推送到 github" });
  assert.equal(yes.asked.length, 0);
  assert.equal(yes.external.length, 1, "listed under 对外操作");
  const sys = await run([cmd("Set-ExecutionPolicy -Scope Process Bypass -WhatIf"), { text: "ok" }], { mode: "auto", text: "部署" });
  assert.equal(sys.asked.length, 1, "system changes still ask");
});

test("全权: file tools reach outside the workspace (absolute paths), undoable", async () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-out-")));
  const f = path.join(outside, "note.txt");
  const r = await run([{ calls: [{ name: "write_file", args: { path: f, content: "hi" } }] }, { text: "ok" }], { mode: "full" });
  assert.equal(fs.readFileSync(f, "utf8"), "hi");
  r.agent.checkpoints.undoAll();
  assert.ok(!fs.existsSync(f));
  // Below 全权 the same call asks for the folder; declined, nothing is written.
  const a = await run([{ calls: [{ name: "write_file", args: { path: f, content: "hi" } }] }, { text: "ok" }], { mode: "auto" });
  assert.equal(a.asked.length, 1);
  assert.ok(a.ends[0].denied);
  assert.ok(!fs.existsSync(f));
});

// docs/30: file tools reach outside folders once the user allows the folder, like commands do.
test("outside folders: file tools ask once per folder in 只读 / 询问, read freely in 自动, write after approval", async () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-data-")));
  const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP }; // the temp folder is a free toolchain folder: not here
  process.env.TEMP = process.env.TMP = fs.mkdtempSync(path.join(home, "temp-"));
  try {
    fs.writeFileSync(path.join(outside, "data.csv"), "a,b\n1,2\n");
    const read = (p: string) => ({ calls: [{ name: "read_file", args: { path: p } }] });
    const f = path.join(outside, "data.csv");
    // 询问, declined: refused, nothing read.
    const no = await run([read(f), { text: "ok" }], { mode: "ask" });
    assert.equal(no.asked.length, 1);
    assert.match(no.asked[0].reason ?? "", /工作区以外的文件夹/);
    assert.ok(no.ends[0].denied);
    // 询问, approved once: read.
    const yes = await run([read(f), { text: "ok" }], { mode: "ask", answer: "yes" });
    assert.equal(yes.asked.length, 1);
    assert.match(yes.ends[0].output, /1,2/);
    // 只读 asks too, and still cannot write.
    const ro = await run([read(f), { calls: [{ name: "write_file", args: { path: path.join(outside, "x.txt"), content: "x" } }] }, { text: "ok" }], { mode: "read-only", answer: "yes" });
    assert.match(ro.ends[0].output, /1,2/);
    assert.ok(ro.ends[1].denied);
    assert.ok(!fs.existsSync(path.join(outside, "x.txt")));
    // 自动 reads without asking; writing asks, then works and can be undone.
    const auto = await run([read(f), { calls: [{ name: "edit_file", args: { path: f, old_string: "1,2", new_string: "3,4" } }] }, { text: "ok" }], { mode: "auto", answer: "yes" });
    assert.equal(auto.asked.length, 1, JSON.stringify(auto.asked));
    assert.equal(fs.readFileSync(f, "utf8"), "a,b\n3,4\n");
    auto.agent.checkpoints.undoAll();
    assert.equal(fs.readFileSync(f, "utf8"), "a,b\n1,2\n");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("undo for commands: a command's deletes, edits and new files are put back from the snapshot", async () => {
  const root = project();
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(root, "ignored.txt"), "keep out of snapshots");
  // Node deletes directly (not through the Recycle Bin), so only the snapshot can bring it back.
  const node = (js: string) => cmd(`node -e "${js}"`);
  const r = await run(
    [
      node("require('fs').rmSync('src',{recursive:true})"),
      node("require('fs').writeFileSync('new.txt','n')"),
      cmd(win ? "Get-ChildItem" : "ls"), // only looks: no snapshot, no step
      { text: "ok" },
    ],
    { mode: "auto", root, snapshots: true },
  );
  assert.ok(!fs.existsSync(path.join(root, "src")));
  assert.equal(r.agent.checkpoints.list().length, 2, JSON.stringify(r.agent.checkpoints.list()));
  assert.match(r.agent.checkpoints.undoLast() ?? "", /writeFileSync/);
  assert.ok(!fs.existsSync(path.join(root, "new.txt")));
  r.agent.checkpoints.undoLast();
  assert.equal(fs.readFileSync(path.join(root, "src", "a.js"), "utf8"), "a\n");
  assert.equal(fs.readFileSync(path.join(root, "src", "b.js"), "utf8"), "b\n");
  assert.ok(fs.existsSync(path.join(root, "ignored.txt")));
  assert.ok(!fs.existsSync(path.join(root, ".git")), "the project's own .git is never created");
});

test("undo all mixes edit steps and command steps, newest first", async () => {
  const root = project();
  const r = await run(
    [
      { calls: [{ name: "edit_file", args: { path: "src/a.js", old_string: "a", new_string: "A" } }] },
      cmd(`node -e "require('fs').appendFileSync('src/a.js','more')"`),
      { calls: [{ name: "write_file", args: { path: "src/c.js", content: "c" } }] },
      { text: "ok" },
    ],
    { mode: "auto", root, snapshots: true },
  );
  assert.equal(fs.readFileSync(path.join(root, "src", "a.js"), "utf8"), "A\nmore");
  assert.equal(r.agent.checkpoints.undoAll(), 2);
  assert.equal(fs.readFileSync(path.join(root, "src", "a.js"), "utf8"), "a\n");
  assert.ok(!fs.existsSync(path.join(root, "src", "c.js")));
});

test("Remove-Item keeps its usual behaviour with the Recycle Bin version (errors, other providers)", { skip: !win }, async () => {
  const root = project();
  const out = await core.TOOLS.run_command.run({ command: "Remove-Item nope.txt; $env:TKX='1'; Remove-Item Env:TKX; Write-Output (Test-Path Env:TKX); Remove-Item src" }, { root, checkpoints: new core.Checkpoints() });
  assert.match(out.output, /Cannot find path nope\.txt/);
  assert.match(out.output, /False/);
  assert.match(out.output, /not empty; use -Recurse/);
  assert.ok(fs.existsSync(path.join(root, "src", "a.js")));
});

test("对外操作: a push is recorded with where the branch was, and 「推回去」 moves it back", async () => {
  const remote = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-remote-")));
  git(remote, "init", "--bare", "--quiet", "-b", "main");
  const root = project();
  git(root, "init", "--quiet", "-b", "main");
  git(root, "remote", "add", "origin", remote);
  git(root, "add", "-A");
  git(root, "commit", "--quiet", "-m", "one");
  git(root, "push", "--quiet", "-u", "origin", "main");
  const first = git(root, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(root, "src", "a.js"), "two\n");
  git(root, "commit", "--quiet", "-am", "two");
  const second = git(root, "rev-parse", "HEAD");
  const r = await run([cmd("git push --quiet origin main"), { text: "ok" }], { mode: "full", root });
  assert.equal(git(remote, "rev-parse", "main"), second);
  const op = r.agent.external[0];
  assert.deepEqual(op.pushed, [{ remote: "origin", branch: "main", before: first, after: second }]);
  assert.match(core.revertPush(root, op.pushed!), /已推回/);
  assert.equal(git(remote, "rev-parse", "main"), first);
});
