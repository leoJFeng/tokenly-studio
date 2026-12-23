// Puts the current Python helpers (python/*.py) into pyodide-dist/ as bytecode only (docs/21): each one is
// compiled with Pyodide's own Python (so the .pyc matches the runtime that loads it) and only the .pyc is
// kept in pyodide-dist; the manifest lists them. The desktop installer and Store package pack pyodide-dist,
// so this runs before every desktop build (apps/desktop "dist", scripts/dist-store.mjs); the slow part
// (build-python.mjs: runtime and wheels) only needs re-running when packages change.
// Development, tests and evals load python/*.py directly (NodeSandbox; TOKENLY_OFFICE_PY=dist for the build).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(pkg, "pyodide-dist");
const manifestFile = path.join(dist, "manifest.json");
if (!fs.existsSync(manifestFile)) {
  console.error("pyodide-dist missing: run npm run build:python -w @tokenly-studio/office first");
  process.exit(1);
}
const py = fs.readdirSync(path.join(pkg, "python")).filter((f) => f.endsWith(".py"));

const { loadPyodide } = await import(pathToFileURL(path.join(dist, "pyodide.mjs")).href);
const pyodide = await loadPyodide({ indexURL: dist + path.sep });
pyodide.FS.mkdirTree("/src");
const out = [];
for (const f of py) {
  pyodide.FS.writeFile(`/src/${f}`, fs.readFileSync(path.join(pkg, "python", f)));
  const pyc = f.replace(/\.py$/, ".pyc");
  // Unchecked hash: no source timestamp inside, and the loader never looks for a source file.
  pyodide.runPython(`import py_compile\npy_compile.compile("/src/${f}", cfile="/src/${pyc}", dfile="${f}", doraise=True, invalidation_mode=py_compile.PycInvalidationMode.UNCHECKED_HASH)`);
  fs.writeFileSync(path.join(dist, pyc), pyodide.FS.readFile(`/src/${pyc}`));
  out.push(pyc);
}
// Only bytecode ships: no helper source left in pyodide-dist.
for (const f of fs.readdirSync(dist)) if (f.endsWith(".py")) fs.rmSync(path.join(dist, f));
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
manifest.python = out;
fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
console.log(`compiled ${out.join(", ")} into pyodide-dist (Python ${pyodide.runPython("import sys; sys.version.split()[0]")})`);
