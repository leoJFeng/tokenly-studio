// Builds pyodide-dist/: the offline Python environment the office mode ships with (docs/07).
//  1. Pyodide runtime from the npm package + only the packages the office mode needs (and their
//     dependencies) from the Pyodide CDN; pure-Python wheels Pyodide does not ship from PyPI.
//  2. Every wheel and the standard library precompiled to .pyc with Pyodide's own Python (start-up
//     13 s → 1.8 s: otherwise ~2,000 modules are compiled at every start).
// Downloads are cached in .cache/. Usage: node scripts/build-python.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");
const npmDir = path.dirname(fileURLToPath(import.meta.resolve("pyodide/package.json")));
const VERSION = JSON.parse(fs.readFileSync(path.join(npmDir, "package.json"), "utf8")).version;
const CDN = `https://cdn.jsdelivr.net/pyodide/v${VERSION}/full/`;
const cache = path.join(pkg, ".cache");
const out = path.join(pkg, "pyodide-dist");

// What the office mode imports (docs/07): tables, Excel old and new, Word, PowerPoint, PDF, charts.
export const PYODIDE_PACKAGES = ["pandas", "lxml", "micropip", "pillow", "matplotlib", "xlrd"];
export const PYPI_WHEELS = ["openpyxl", "et-xmlfile", "xlsxwriter", "python-docx", "python-pptx", "typing-extensions", "pypdf"];

fs.mkdirSync(cache, { recursive: true });
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json"]) fs.copyFileSync(path.join(npmDir, f), path.join(cache, f));

const lock = JSON.parse(fs.readFileSync(path.join(npmDir, "pyodide-lock.json"), "utf8"));
const need = new Set();
const visit = (n) => {
  if (need.has(n)) return;
  if (!lock.packages[n]) throw new Error(`not in Pyodide ${VERSION}: ${n}`);
  need.add(n);
  lock.packages[n].depends.forEach(visit);
};
PYODIDE_PACKAGES.forEach(visit);

async function get(url, file) {
  if (fs.existsSync(file)) return;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
}
const wheels = [];
for (const n of need) {
  const f = lock.packages[n].file_name;
  await get(CDN + f, path.join(cache, f));
  wheels.push(f);
}
const pypi = [];
for (const name of PYPI_WHEELS) {
  const j = await (await fetch(`https://pypi.org/pypi/${name}/json`)).json();
  const w = j.urls.find((u) => u.packagetype === "bdist_wheel" && /none-any\.whl$/.test(u.filename));
  if (!w) throw new Error(`no pure-Python wheel on PyPI: ${name}`);
  await get(w.url, path.join(cache, w.filename));
  pypi.push(w.filename);
}

// Compile with Pyodide's own Python (bytecode must match its version). Unchecked-hash .pyc (PEP 552)
// stay valid without the source next to them.
const { loadPyodide } = await import(pathToFileURL(path.join(npmDir, "pyodide.mjs")).href);
const py = await loadPyodide({ indexURL: cache + path.sep });
py.runPython(`
import io, zipfile, importlib.util, marshal
def to_pyc(data):
    zin = zipfile.ZipFile(io.BytesIO(data.to_bytes() if hasattr(data, "to_bytes") else data))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            body = zin.read(info)
            name = info.filename
            if name.endswith(".py") and ".dist-info/" not in name and ".data/" not in name:
                try:
                    code = compile(body, name, "exec", dont_inherit=True, optimize=0)
                except SyntaxError:
                    zout.writestr(info, body)
                    continue
                zout.writestr(name + "c", importlib.util.MAGIC_NUMBER + (1).to_bytes(4, "little") + importlib.util.source_hash(body) + marshal.dumps(code))
            else:
                zout.writestr(info, body)
    return buf.getvalue()
`);
const toPyc = py.globals.get("to_pyc");
for (const f of ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "pyodide-lock.json"]) fs.copyFileSync(path.join(cache, f), path.join(out, f));
for (const f of [...wheels, ...pypi, "python_stdlib.zip"]) fs.writeFileSync(path.join(out, f), Buffer.from(toPyc(new Uint8Array(fs.readFileSync(path.join(cache, f)))).toJs()));
for (const f of fs.readdirSync(path.join(pkg, "python"))) fs.copyFileSync(path.join(pkg, "python", f), path.join(out, f));
fs.writeFileSync(path.join(out, "manifest.json"), JSON.stringify({ version: VERSION, wheels: [...wheels, ...pypi], python: fs.readdirSync(path.join(pkg, "python")) }, null, 2));
const total = fs.readdirSync(out).reduce((a, f) => a + fs.statSync(path.join(out, f)).size, 0);
console.log(`pyodide-dist: Pyodide ${VERSION}, ${wheels.length + pypi.length} wheels (${[...need].sort().join(", ")} + ${PYPI_WHEELS.join(", ")}), ${(total / 1048576).toFixed(1)} MB`);
