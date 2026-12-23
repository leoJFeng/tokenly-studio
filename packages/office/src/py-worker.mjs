// Worker thread for NodeSandbox: loads the offline Python environment (pyodide-dist) and runs code.
// Plain JS on purpose: worker threads cannot load TypeScript without a loader.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { dist, pythonDir, helpersDir, fontPath, fontFile } = workerData;
const { loadPyodide } = await import(pathToFileURL(path.join(dist, "pyodide.mjs")).href);
let py, ns;

async function init({ files }) {
  const t = performance.now();
  py = await loadPyodide({ indexURL: dist + path.sep });
  const manifest = JSON.parse(fs.readFileSync(path.join(dist, "manifest.json"), "utf8"));
  // Forward slashes: with a Windows path Pyodide takes "d:\…" for the package name and installs nothing.
  await py.loadPackage(manifest.wheels.map((w) => path.join(dist, w).replaceAll("\\", "/")), { messageCallback: () => {} });
  py.FS.mkdirTree(helpersDir);
  // Helpers from the source folder when given (development, tests, evals), else from the build.
  const helpers = pythonDir ?? dist;
  for (const f of pythonDir ? fs.readdirSync(pythonDir).filter((x) => x.endsWith(".py")) : manifest.python) py.FS.writeFile(`${helpersDir}/${f}`, fs.readFileSync(path.join(helpers, f)));
  if (fontFile && fs.existsSync(fontFile)) {
    py.FS.mkdirTree(path.posix.dirname(fontPath));
    py.FS.writeFile(fontPath, fs.readFileSync(fontFile));
  }
  for (const [p, bytes] of Object.entries(files ?? {})) {
    py.FS.mkdirTree(path.posix.dirname(p));
    py.FS.writeFile(p, bytes);
  }
  py.FS.mkdirTree("/work/in");
  py.FS.mkdirTree("/work/out");
  py.runPython(`import sys\nsys.path.insert(0, ${JSON.stringify(helpersDir)})`);
  ns = py.globals.get("dict")();
  return { ms: Math.round(performance.now() - t) };
}

async function run({ code, fresh }) {
  let out = "";
  py.setStdout({ batched: (l) => (out += l + "\n") });
  py.setStderr({ batched: (l) => (out += l + "\n") });
  let error = null;
  try {
    await py.runPythonAsync(code, { globals: fresh ? py.globals.get("dict")() : ns });
  } catch (e) {
    error = String(e.message).split("\n").slice(-8).join("\n");
  }
  return { out, error };
}

function files({ dir }) {
  const out = {};
  const walk = (d) => {
    if (!py.FS.analyzePath(d).exists) return;
    for (const name of py.FS.readdir(d)) {
      if (name === "." || name === "..") continue;
      const p = `${d}/${name}`;
      if (py.FS.isDir(py.FS.stat(p).mode)) walk(p);
      else out[p] = py.FS.readFile(p);
    }
  };
  walk(dir);
  return out;
}

function write({ path: p, bytes }) {
  py.FS.mkdirTree(path.posix.dirname(p));
  py.FS.writeFile(p, bytes);
  return true;
}

parentPort.on("message", async ({ id, op, args }) => {
  try {
    const value = op === "init" ? await init(args) : op === "run" ? await run(args) : op === "files" ? files(args) : op === "write" ? write(args) : null;
    parentPort.postMessage({ id, value });
  } catch (e) {
    parentPort.postMessage({ id, error: String(e?.message ?? e) });
  }
});
