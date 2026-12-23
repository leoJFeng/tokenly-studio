/**
 * PythonSandbox for Node (tests, evals, CLI): Pyodide in a worker thread, so a call that runs too long
 * can be cut off by terminating the worker; the interpreter is restarted with the inputs and whatever
 * was already in /work/out, and the model is told its variables are gone.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { FONT_PATH, HELPERS_DIR, type PyResult, type PythonSandbox } from "./sandbox.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
export const PYODIDE_DIST = path.resolve(here, "..", "pyodide-dist");
/** The Python helpers' source (tokenly_office.py, office_render.py): always the current version.
 *  TOKENLY_OFFICE_PY=dist loads the built .pyc from pyodide-dist instead, as the installed app does (docs/21). */
const PYTHON_SRC = process.env.TOKENLY_OFFICE_PY === "dist" ? undefined : path.resolve(here, "..", "python");
const DEFAULT_TIMEOUT = 120_000;

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };

export class NodeSandbox implements PythonSandbox {
  private worker!: Worker;
  private seq = 0;
  private pending = new Map<number, Pending>();
  restarts = 0;
  private kept: Record<string, Uint8Array> = {};
  startMs = 0;

  private inputs: Record<string, Uint8Array>;
  private fontFile: string | undefined;

  private constructor(inputs: Record<string, Uint8Array>, fontFile: string | undefined) {
    this.inputs = inputs;
    this.fontFile = fontFile;
  }

  /** `inputs`: sandbox path → bytes (normally under /work/in). `fontFile`: a CJK font for charts in Word reports. */
  static async start(inputs: Record<string, Uint8Array>, o: { fontFile?: string } = {}) {
    if (!fs.existsSync(path.join(PYODIDE_DIST, "manifest.json"))) throw new Error(`Python 环境还没有构建：在 packages/office 里运行 npm run build:python`);
    const s = new NodeSandbox(inputs, o.fontFile ?? defaultFont());
    await s.boot(inputs);
    return s;
  }

  private async boot(files: Record<string, Uint8Array>) {
    this.worker = new Worker(path.join(here, "py-worker.mjs"), { workerData: { dist: PYODIDE_DIST, pythonDir: PYTHON_SRC, helpersDir: HELPERS_DIR, fontPath: FONT_PATH, fontFile: this.fontFile } });
    this.pending = new Map();
    this.worker.on("message", ({ id, value, error }) => {
      const p = this.pending.get(id);
      this.pending.delete(id);
      if (p) (error ? p.reject(new Error(error)) : p.resolve(value));
    });
    this.worker.on("error", (e) => {
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    });
    const r = (await this.call("init", { files }, 180_000)) as { ms: number };
    this.startMs = r.ms;
  }

  private call(op: string, args: unknown, timeout = 0): Promise<unknown> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = timeout
        ? setTimeout(() => {
            if (this.pending.has(id)) {
              this.pending.delete(id);
              reject(Object.assign(new Error("timeout"), { timeout: true }));
            }
          }, timeout)
        : undefined;
      const done = <T,>(f: (v: T) => void) => (v: T) => {
        clearTimeout(timer);
        f(v);
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.worker.postMessage({ id, op, args });
    });
  }

  async run(code: string, o: { timeoutMs?: number; fresh?: boolean } = {}): Promise<PyResult> {
    const timeout = o.timeoutMs ?? DEFAULT_TIMEOUT;
    try {
      const r = (await this.call("run", { code, fresh: !!o.fresh }, timeout)) as PyResult;
      // A hung interpreter cannot hand its files over, so keep a copy of /work/out after every call.
      this.kept = await this.files("/work/out");
      return r;
    } catch (e) {
      if (!(e as { timeout?: boolean }).timeout) throw e;
      await this.worker.terminate();
      this.restarts++;
      await this.boot({ ...this.inputs, ...this.kept });
      return { out: "", error: `运行超过 ${timeout / 1000} 秒被中止，Python 环境已重启：之前的变量都没有了（/work/out 里的文件还在）。请换更省时的做法，例如只读需要的列、分块处理。`, timedOut: true };
    }
  }

  files(dir: string) {
    return this.call("files", { dir }, 60_000) as Promise<Record<string, Uint8Array>>;
  }

  async write(p: string, bytes: Uint8Array) {
    await this.call("write", { path: p, bytes }, 60_000);
  }

  async close() {
    await this.worker?.terminate();
  }
}

/** A CJK font for matplotlib charts: the system's 微软雅黑 / 黑体 on Windows, Noto / PingFang elsewhere. */
function defaultFont() {
  return ["C:/Windows/Fonts/msyh.ttc", "C:/Windows/Fonts/simhei.ttf", "/System/Library/Fonts/PingFang.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"].find((f) => fs.existsSync(f));
}
