/**
 * The office mode's Python sandbox in the desktop app (docs/07): Pyodide in a hidden window with its
 * own in-memory session. That session serves only tkpy:// (the Python runtime, our helpers, a CJK
 * font, and the input files of this sandbox) and refuses every other request, so the code the model
 * writes has no network, no Node and no disk: input files come in by fetch, outputs leave as bytes.
 * A call that runs too long destroys the window; a new one starts with the inputs and the last copy
 * of /work/out. Same interface as NodeSandbox (packages/office).
 */
import fs from "node:fs";
import path from "node:path";
import { app, BrowserWindow, protocol, session, type Session } from "electron";
import type { PyResult, PythonSandbox } from "@tokenly-studio/office";

const SCHEME = "tkpy";
const DEFAULT_TIMEOUT = 120_000;

/**
 * Must run before app "ready". Electron takes one list of privileged schemes for the whole app, so
 * other schemes (「创作」's tkmedia, docs/13) are registered here too.
 */
export function registerPythonScheme(extra: string[] = []) {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
    ...extra.map((scheme) => ({ scheme, privileges: { standard: true, secure: true, stream: true } })),
  ]);
}

/** Where the Python runtime and helpers are: next to the app when packaged, the build folder in development. */
function locations(here: string) {
  if (app.isPackaged) {
    const dist = path.join(process.resourcesPath, "pyodide");
    return { dist, python: dist };
  }
  const pkg = path.resolve(here, "..", "..", "..", "packages", "office");
  return { dist: path.join(pkg, "pyodide-dist"), python: path.join(pkg, "python") };
}

const FONT = ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf", "/System/Library/Fonts/PingFang.ttc"].find((f) => fs.existsSync(f));
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".py": "text/plain" };

const RUNNER_HTML = `<!doctype html><meta charset="utf-8"><title>python</title><script type="module" src="${SCHEME}://local/app/runner.js"></script>`;
const RUNNER_JS = `
import { loadPyodide } from "${SCHEME}://local/dist/pyodide.mjs";
let py, ns;
const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(r.status + " " + u); return r; };
const b64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
window.tk = {
  async init(id) {
    const t = performance.now();
    py = await loadPyodide({ indexURL: "${SCHEME}://local/dist/" });
    const m = await (await get("${SCHEME}://local/dist/manifest.json")).json();
    await py.loadPackage(m.wheels.map((w) => "${SCHEME}://local/dist/" + w), { messageCallback: () => {} });
    py.FS.mkdirTree("/opt/tokenly");
    for (const f of await (await get("${SCHEME}://local/py/list.json")).json()) py.FS.writeFile("/opt/tokenly/" + f, new Uint8Array(await (await get("${SCHEME}://local/py/" + f)).arrayBuffer()));
    try { const font = await fetch("${SCHEME}://local/font/cjk"); if (font.ok) { py.FS.mkdirTree("/fonts"); py.FS.writeFile("/fonts/cjk.ttf", new Uint8Array(await font.arrayBuffer())); } } catch {}
    for (const p of await (await get("${SCHEME}://local/in/" + id + "/list.json")).json()) {
      const bytes = new Uint8Array(await (await get("${SCHEME}://local/in/" + id + "/file?p=" + encodeURIComponent(p))).arrayBuffer());
      py.FS.mkdirTree(p.slice(0, p.lastIndexOf("/")));
      py.FS.writeFile(p, bytes);
    }
    py.FS.mkdirTree("/work/in"); py.FS.mkdirTree("/work/out");
    py.runPython("import sys\\nsys.path.insert(0, '/opt/tokenly')");
    ns = py.globals.get("dict")();
    return Math.round(performance.now() - t);
  },
  async run(code, fresh) {
    let out = "";
    py.setStdout({ batched: (l) => (out += l + "\\n") });
    py.setStderr({ batched: (l) => (out += l + "\\n") });
    let error = null;
    try { await py.runPythonAsync(code, { globals: fresh ? py.globals.get("dict")() : ns }); }
    catch (e) { error = String(e.message).split("\\n").slice(-8).join("\\n"); }
    return { out, error };
  },
  files(dir) {
    const out = {};
    const walk = (d) => {
      if (!py.FS.analyzePath(d).exists) return;
      for (const n of py.FS.readdir(d)) {
        if (n === "." || n === "..") continue;
        const p = d + "/" + n;
        if (py.FS.isDir(py.FS.stat(p).mode)) walk(p); else out[p] = b64(py.FS.readFile(p));
      }
    };
    walk(dir);
    return out;
  },
  write(p, data) { py.FS.mkdirTree(p.slice(0, p.lastIndexOf("/"))); py.FS.writeFile(p, unb64(data)); return true; },
};
`;

/** Input files of each live sandbox: sandbox path → file on disk (read when the page asks). */
const inputs = new Map<string, Map<string, string>>();
let ses: Session | null = null;

function sandboxSession(here: string) {
  if (ses) return ses;
  const loc = locations(here);
  ses = session.fromPartition("tkpy-sandbox"); // in memory: nothing kept between runs
  ses.protocol.handle(SCHEME, async (req) => {
    const u = new URL(req.url);
    const [part, ...restParts] = u.pathname.slice(1).split("/");
    const rest = restParts.join("/");
    const send = (file: string) => (fs.existsSync(file) && fs.statSync(file).isFile() ? new Response(fs.readFileSync(file), { headers: { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" } }) : new Response("not found", { status: 404 }));
    const inside = (dir: string, rel: string) => {
      const p = path.normalize(path.join(dir, decodeURIComponent(rel)));
      return p.startsWith(path.normalize(dir) + path.sep) ? p : null;
    };
    if (u.host !== "local") return new Response("no", { status: 403 });
    if (part === "app" && rest === "runner.html") return new Response(RUNNER_HTML, { headers: { "content-type": "text/html", "content-security-policy": `default-src ${SCHEME}:; script-src ${SCHEME}: 'wasm-unsafe-eval'; connect-src ${SCHEME}:` } });
    if (part === "app" && rest === "runner.js") return new Response(RUNNER_JS, { headers: { "content-type": "text/javascript" } });
    if (part === "dist") return send(inside(loc.dist, rest) ?? "");
    // Packaged: the .pyc the manifest lists (docs/21); development: the source.
    if (part === "py" && rest === "list.json") return Response.json(app.isPackaged ? JSON.parse(fs.readFileSync(path.join(loc.dist, "manifest.json"), "utf8")).python : fs.readdirSync(loc.python).filter((f) => f.endsWith(".py")));
    if (part === "py") return send(inside(loc.python, rest) ?? "");
    if (part === "font") return FONT ? send(FONT) : new Response("none", { status: 404 });
    if (part === "in") {
      const [id, what] = restParts;
      const files = inputs.get(id);
      if (!files) return new Response("gone", { status: 404 });
      if (what === "list.json") return Response.json([...files.keys()]);
      const real = files.get(u.searchParams.get("p") ?? "");
      return real ? send(real) : new Response("not found", { status: 404 });
    }
    return new Response("no", { status: 403 });
  });
  // Nothing but tkpy:// — no network for the code the model writes.
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !d.url.startsWith(`${SCHEME}://`) && !d.url.startsWith("devtools://") }));
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  return ses;
}

let seq = 0;

export class ElectronSandbox implements PythonSandbox {
  private win: BrowserWindow | null = null;
  private id = "";
  private here: string;
  private files_: Map<string, string>;
  private kept: Record<string, string> = {}; // /work/out as base64, to restore after a restart
  restarts = 0;
  startMs = 0;

  private constructor(here: string, files: Map<string, string>) {
    this.here = here;
    this.files_ = files;
  }

  /** `files`: sandbox path (/work/in/…) → file on disk. `here`: the main bundle's folder. */
  static async start(here: string, files: Map<string, string>) {
    const s = new ElectronSandbox(here, files);
    await s.boot();
    return s;
  }

  private async boot() {
    const loc = locations(this.here);
    if (!fs.existsSync(path.join(loc.dist, "manifest.json"))) throw new Error("办公模式的 Python 环境缺失，请重新安装 Tokenly Studio");
    this.id = `s${++seq}`;
    inputs.set(this.id, this.files_);
    this.win = new BrowserWindow({
      show: false,
      webPreferences: { session: sandboxSession(this.here), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, spellcheck: false },
    });
    this.win.webContents.on("will-navigate", (e) => e.preventDefault());
    this.win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    if (!app.isPackaged) {
      this.win.webContents.on("console-message", (e) => console.log(`[py] ${(e as unknown as { message: string }).message}`));
      this.win.webContents.on("did-fail-load", (_e, code, desc, url) => console.log(`[py] load failed ${code} ${desc} ${url}`));
    }
    await this.win.loadURL(`${SCHEME}://local/app/runner.html`);
    await this.js("new Promise((r) => { const t = setInterval(() => { if (window.tk) { clearInterval(t); r(true); } }, 20); })", 30_000);
    this.startMs = (await this.js(`tk.init(${JSON.stringify(this.id)})`, 180_000)) as number;
    for (const [p, data] of Object.entries(this.kept)) await this.js(`tk.write(${JSON.stringify(p)}, ${JSON.stringify(data)})`, 60_000);
  }

  private js(code: string, timeout: number): Promise<unknown> {
    const run = this.win!.webContents.executeJavaScript(code, true);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(Object.assign(new Error("timeout"), { timeout: true })), timeout);
      run.then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      );
    });
  }

  async run(code: string, o: { timeoutMs?: number; fresh?: boolean } = {}): Promise<PyResult> {
    const timeout = o.timeoutMs ?? DEFAULT_TIMEOUT;
    try {
      const r = (await this.js(`tk.run(${JSON.stringify(code)}, ${!!o.fresh})`, timeout)) as PyResult;
      this.kept = (await this.js(`tk.files("/work/out")`, 60_000)) as Record<string, string>;
      return r;
    } catch (e) {
      if (!(e as { timeout?: boolean }).timeout) throw e;
      this.win?.destroy();
      inputs.delete(this.id);
      this.restarts++;
      await this.boot();
      return { out: "", error: `运行超过 ${timeout / 1000} 秒被中止，Python 环境已重启：之前的变量都没有了（/work/out 里的文件还在）。请换更省时的做法，例如只读需要的列、分块处理。`, timedOut: true };
    }
  }

  async files(dir: string) {
    const raw = (await this.js(`tk.files(${JSON.stringify(dir)})`, 60_000)) as Record<string, string>;
    return Object.fromEntries(Object.entries(raw).map(([p, b]) => [p, new Uint8Array(Buffer.from(b, "base64"))]));
  }

  async write(p: string, bytes: Uint8Array) {
    await this.js(`tk.write(${JSON.stringify(p)}, ${JSON.stringify(Buffer.from(bytes).toString("base64"))})`, 60_000);
  }

  async close() {
    inputs.delete(this.id);
    this.win?.destroy();
    this.win = null;
  }
}
