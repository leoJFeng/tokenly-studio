/**
 * Where the office agent's Python runs. The desktop app runs Pyodide in a hidden, sandboxed window
 * (no Node, no network, files in and out as bytes; docs/07); Node (tests, evals, CLI) runs it in a
 * worker thread (node-sandbox.ts). Both restart the interpreter when a call runs too long.
 */
export type PyResult = { out: string; error: string | null; timedOut?: boolean };

export interface PythonSandbox {
  /** Runs code in the session's namespace (or a fresh one). On timeout the sandbox restarts, keeping /work/out. */
  run(code: string, opts?: { timeoutMs?: number; fresh?: boolean }): Promise<PyResult>;
  /** All files under a folder, by full path. */
  files(dir: string): Promise<Record<string, Uint8Array>>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  close(): Promise<void>;
}

/** Python helpers the sandboxes put at this path (tokenly_office.py, office_render.py). */
export const HELPERS_DIR = "/opt/tokenly";
export const FONT_PATH = "/fonts/cjk.ttf";
