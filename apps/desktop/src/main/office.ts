/**
 * Office mode in the desktop app (docs/06 C, docs/08, docs/18): the user picks a folder; its files are copied
 * into the Python sandbox (read only); the OfficeAgent works on them; whatever it produces is saved to
 * 「Tokenly 输出/<时间>」 inside that folder, never over an existing file. Questions the agent asks reach the
 * window as cards; the answer comes back by office:answer.
 * docs/18: pictures and scanned PDFs (through a model that can see, pasted screenshots too), web search, previews
 * of the deliverables, PDF copies, and — only when the user turns it on for the task — changes to the folder
 * itself, each list approved by the user, replaced files backed up, and every change undoable.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, BrowserWindow, dialog, shell } from "electron";
import { deleteSession, listSessions, loadSession, newSessionId, saveSession, STUDIO_HOME, type Client, type ModelInfo, type SessionData, type WebService } from "@tokenly-studio/core";
import { FONT_PATH, OfficeAgent, previewHtml, previewPages, Stopped, type FileOp, type OfficeEvent, type PreviewData } from "@tokenly-studio/office";
import { applyChanges, planChanges, undoChanges } from "./office-files.ts";
import { ElectronSandbox } from "./py-sandbox.ts";

export const OUTPUT_DIR = "Tokenly 输出";
const BACKUP_DIR = "备份";
const PASTE_DIR = "粘贴的截图";
const MAX_FILES = 500;
const MAX_FILE = 100 * 1024 * 1024;
const MAX_TOTAL = 400 * 1024 * 1024;
const SKIP_DIRS = new Set([OUTPUT_DIR, "node_modules", ".git", "$RECYCLE.BIN", "System Volume Information"]);
const IMAGE_MIME = /^image\/(png|jpeg|webp|gif|bmp)$/;

type Deps = {
  here: string;
  /** For dialogs: the window that asked. */
  win: () => BrowserWindow | null;
  /** Events to every window; each page keeps its own task's (by id). */
  send: (channel: string, payload: unknown) => void;
  /** A task opened (true) or closed (false) in the calling window (docs/25). */
  owner: (id: string, open: boolean) => void;
  handle: (channel: string, fn: (...args: never[]) => unknown) => void;
  /** Tokenly's API or the user's own provider, by model (docs/11). */
  clientFor: (m: ModelInfo) => Client;
  model: (id: string) => ModelInfo;
  /** web_search / read_page for a model without a built-in search (docs/18). */
  webFor: (m: ModelInfo) => WebService | undefined;
};

type Live = {
  session: SessionData; // what is saved (encrypted, on this computer only)
  savedUsd: number; // the agent's cost already added to session.costUsd
  agent: OfficeAgent;
  box: ElectronSandbox;
  folder: string;
  inputs: Map<string, string>; // sandbox path → file on disk (what a restarted sandbox loads again)
  outDir: string | null;
  written: Map<string, string>; // sandbox path → file on disk
  abort: AbortController | null;
};

/** Files of a folder for the sandbox, with what was left out and why. */
export function readFolder(folder: string) {
  const files = new Map<string, string>();
  const skipped: { path: string; why: string }[] = [];
  let total = 0;
  const top = path.basename(folder) || "文件";
  const walk = (dir: string, rel: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith(".")) continue;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p, r);
        continue;
      }
      if (!e.isFile() || e.name.startsWith("~$")) continue; // Office lock files
      const size = fs.statSync(p).size;
      if (size > MAX_FILE) skipped.push({ path: r, why: `超过 ${MAX_FILE / 1048576} MB` });
      else if (files.size >= MAX_FILES) skipped.push({ path: r, why: `超过 ${MAX_FILES} 个文件` });
      else if (total + size > MAX_TOTAL) skipped.push({ path: r, why: `总大小超过 ${MAX_TOTAL / 1048576} MB` });
      else {
        files.set(`/work/in/${top}/${r}`, p);
        total += size;
      }
    }
  };
  walk(folder, "");
  return { files, skipped, total };
}

/** Folders that must not be handed over as a whole. */
export function refuseFolder(folder: string): string | null {
  const p = path.resolve(folder);
  if (path.parse(p).root === p) return "不能选整个磁盘，请选一个具体的文件夹";
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (home && path.resolve(home) === p) return "不能选整个用户文件夹，请选一个具体的文件夹";
  if (/^[a-z]:\\(windows|program files|program files \(x86\)|programdata)(\\|$)/i.test(p)) return "不能选系统或程序文件夹";
  return null;
}

const stampNow = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ").replace(/:/g, "");
const notesFile = () => path.join(STUDIO_HOME(), "office-notes.md");
export const readNotes = () => {
  try {
    return fs.readFileSync(notesFile(), "utf8").trim();
  } catch {
    return "";
  }
};
const pasteDir = (sessionId: string) => path.join(app.getPath("userData"), "office-paste", sessionId);

/** Prints an HTML page to PDF in a hidden window without scripts. Decks use their 16:9 page size; tables print landscape. */
async function printPdf(html: string, landscape: boolean): Promise<Buffer> {
  const tmp = path.join(os.tmpdir(), `tokenly-pdf-${process.pid}-${Date.now()}.html`);
  fs.writeFileSync(tmp, html);
  const w = new BrowserWindow({ show: false, width: 1100, height: 800, webPreferences: { javascript: false, sandbox: true, contextIsolation: true } });
  try {
    await w.loadFile(tmp);
    return await w.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true, landscape, pageSize: "A4" });
  } finally {
    w.destroy();
    fs.rmSync(tmp, { force: true });
  }
}

export function registerOffice(d: Deps) {
  const sessions = new Map<string, Live>();
  const asks = new Map<string, (answer: string) => void>();
  const budgets = new Map<string, (go: boolean) => void>();
  const approvals = new Map<string, (ok: boolean) => void>();
  let seq = 0;
  const send = d.send;
  const live = (id: string) => {
    const l = sessions.get(String(id));
    if (!l) throw new Error("任务已关闭");
    return l;
  };
  const refuseAll = () => {
    for (const [k, f] of approvals) {
      f(false);
      approvals.delete(k);
    }
  };

  /** The task as saved: conversation, cost and the deliverables (office history, docs/06 F6). */
  function save(l: Live, outputs: { name: string; path: string }[]) {
    const s = l.session;
    s.items = l.agent.items;
    s.usage = l.agent.usage;
    s.costUsd += l.agent.usd - l.savedUsd;
    l.savedUsd = l.agent.usd;
    s.updatedAt = Date.now();
    s.outDir = l.outDir;
    const known = new Map((s.outputs ?? []).map((o) => [o.path, o]));
    for (const o of outputs) known.set(o.path, o);
    s.outputs = [...known.values()];
    if (!s.title) {
      const first = s.items.find((i) => i.type === "user") as { text?: string } | undefined;
      s.title = (first?.text ?? "").split("\n\n---\n")[0].slice(0, 60);
    }
    if (s.items.length) saveSession(s, undefined, "office");
  }

  /** New or changed files in /work/out → 「Tokenly 输出/<时间>」; returns what is there now. */
  async function saveOutputs(l: Live) {
    const out = await l.box.files("/work/out");
    const saved: { name: string; path: string }[] = [];
    for (const [p, bytes] of Object.entries(out)) {
      if (p.endsWith("/result.json")) continue;
      if (!l.outDir) {
        const stamp = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 16).replace("T", " ").replace(":", "");
        l.outDir = path.join(l.folder, OUTPUT_DIR, stamp);
        fs.mkdirSync(l.outDir, { recursive: true });
      }
      let dest = l.written.get(p);
      if (!dest) {
        const rel = p.replace("/work/out/", "");
        dest = path.join(l.outDir, rel);
        // Never over a file that is not ours (it would only happen if the user put one there).
        for (let n = 2; fs.existsSync(dest); n++) dest = path.join(l.outDir, rel.replace(/(\.[^.]+)?$/, ` (${n})$1`));
        l.written.set(p, dest);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest + ".part", Buffer.from(bytes));
      fs.renameSync(dest + ".part", dest); // whole files only, never half-written
      saved.push({ name: path.relative(l.outDir!, dest), path: dest });
    }
    return saved;
  }

  /** A deliverable as preview data: office_view.preview() in the task's sandbox (the report spec for decks). */
  async function previewData(l: Live, sandboxPath: string): Promise<PreviewData> {
    const spec = l.agent.specFor(sandboxPath);
    let specPath = "None";
    if (spec && /\.pptx$/i.test(sandboxPath)) {
      await l.box.write("/tmp/preview/spec.json", new TextEncoder().encode(JSON.stringify(spec)));
      specPath = JSON.stringify("/tmp/preview/spec.json");
    }
    const font = JSON.stringify(FONT_PATH);
    const r = await l.box.run(`import os, office_view\nprint(office_view.preview(${JSON.stringify(sandboxPath)}, ${specPath}, ${font} if os.path.exists(${font}) else None))`, { fresh: true, timeoutMs: 120_000 });
    try {
      return JSON.parse((r.out || "").trim().split("\n").pop() || "");
    } catch {
      return { kind: "error", error: r.error ?? "预览失败" };
    }
  }

  /** export_pdf: the same page as the preview, printed; saved next to the original in /work/out. */
  async function exportPdf(l: Live, file: string): Promise<string> {
    const src = `/work/out/${file}`;
    const all = await l.box.files("/work/out");
    if (!all[src]) return `导出失败：没有生成过 ${file}`;
    if (!/\.(docx|pptx|xlsx)$/i.test(file)) return "导出失败：只能导出 Word、PowerPoint、Excel 文件";
    const data = await previewData(l, src);
    if (data.kind === "error" || data.kind === "none") return `导出失败：${data.kind === "error" ? data.error : "无法读取"}`;
    const name = file.replace(/\.[^.]+$/, "");
    const pdf = await printPdf(previewHtml(data, path.basename(name)), data.kind === "pptx" || data.kind === "xlsx");
    await l.box.write(`/work/out/${name}.pdf`, new Uint8Array(pdf));
    return `已生成 ${name}.pdf（${Math.ceil(pdf.length / 1024)} KB，内容与 ${file} 一致）`;
  }

  /** organize_files: plan → the user approves the list → back up and apply → recorded for undo. */
  async function organize(l: Live, id: string, ops: FileOp[], reason: string): Promise<string> {
    const out = await l.box.files("/work/out");
    const { plan, problems } = planChanges(l.folder, ops, new Set(Object.keys(out)), OUTPUT_DIR);
    if (problems.length) return `没有执行（文件夹没有改动），请改正后重新调用：\n- ${problems.join("\n- ")}`;
    const reqId = `c${++seq}`;
    const ok = await new Promise<boolean>((resolve) => {
      approvals.set(reqId, resolve);
      send("office:organize", { id, reqId, reason, ops: plan.map((p) => p.desc) });
    });
    if (!ok) return "用户没有同意，文件夹没有改动。问用户想怎么调整，不要再直接提交同样的列表。";
    const stamp = stampNow();
    const backupRoot = path.join(l.folder, OUTPUT_DIR, BACKUP_DIR, stamp);
    const { done, error } = applyChanges(l.folder, plan, out, backupRoot);
    if (done.length) {
      fs.mkdirSync(backupRoot, { recursive: true });
      fs.writeFileSync(path.join(backupRoot, "操作记录.json"), JSON.stringify({ reason, done }, null, 1));
      const o = (l.session.office ??= {});
      (o.changes ??= []).push({ stamp, ops: done });
      save(l, []);
      send("office:changed", { id, stamp, count: done.length, reason });
    }
    const list = done.map((c) => `${c.op} ${c.from ? `${c.from} → ` : ""}${c.to}`).join("；");
    const backed = done.some((c) => c.op === "replace") ? `替换前的原文件备份在「${OUTPUT_DIR}/${BACKUP_DIR}/${stamp}」。` : "";
    if (error) return `执行到一半出错（${error}）。已完成 ${done.length} 项：${list || "无"}。${backed}用户可以在任务里撤销已完成的部分。`;
    return `已完成 ${done.length} 项：${list}。${backed}用户可以在任务里一键撤销。注意：你看到的 /work/in 还是改动前的文件。`;
  }

  d.handle("office:pick-folder", async () => {
    // UI tests on an unpackaged build: STUDIO_DEV_PICK replaces the dialog.
    if (!app.isPackaged && process.env.STUDIO_DEV_PICK) return process.env.STUDIO_DEV_PICK;
    const w = d.win();
    const r = w ? await dialog.showOpenDialog(w, { title: "选择要处理的文件夹", properties: ["openDirectory"] }) : null;
    return r && !r.canceled ? r.filePaths[0] : null;
  });

  d.handle("office:sessions", () => listSessions(undefined, "office").slice(0, 50));
  d.handle("office:delete-session", (id: string) => {
    deleteSession(String(id), "office");
    fs.rmSync(pasteDir(String(id)), { recursive: true, force: true });
  });
  d.handle("office:notes-get", () => readNotes());
  d.handle("office:notes-set", (text: string) => {
    fs.mkdirSync(STUDIO_HOME(), { recursive: true });
    fs.writeFileSync(notesFile(), String(text ?? "").slice(0, 4000));
  });

  d.handle("office:start", async (o: { folder?: string; model?: string; budget?: number; resume?: string; web?: boolean; organize?: boolean; vision?: string }) => {
    if (o.resume && [...sessions.values()].some((l) => l.session.id === String(o.resume))) throw new Error("这个任务已经在另一个窗口里打开了");
    const resumed = o.resume ? loadSession(String(o.resume), undefined, "office") : null;
    if (o.resume && !resumed) throw new Error("找不到这个任务记录");
    const folder = resumed?.root ?? String(o.folder ?? "");
    if (resumed && !fs.existsSync(folder)) throw new Error(`原文件夹已不存在：${folder}`);
    if (!folder || !fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) throw new Error("文件夹不存在");
    const refused = refuseFolder(folder);
    if (refused) throw new Error(refused);
    const { files, skipped, total } = readFolder(folder);
    const session: SessionData = resumed ?? { id: newSessionId(), title: "", root: folder, model: String(o.model || "gpt-6.1-terra"), createdAt: Date.now(), updatedAt: Date.now(), items: [], usage: { input: 0, cached: 0, output: 0 }, costUsd: 0, outDir: null, outputs: [] };
    // Settings of a new task; a reopened task keeps its own.
    if (!resumed) session.office = { web: !!o.web, organize: !!o.organize, vision: o.vision || undefined };
    const settings = session.office ?? {};
    // Screenshots pasted into this task earlier.
    const top = path.basename(folder) || "文件";
    const pd = pasteDir(session.id);
    if (fs.existsSync(pd)) for (const f of fs.readdirSync(pd)) files.set(`/work/in/${top}/${PASTE_DIR}/${f}`, path.join(pd, f));
    if (!files.size) throw new Error("这个文件夹里没有可以处理的文件");
    const box = await ElectronSandbox.start(d.here, files);
    const id = `o${++seq}`;
    const m = d.model(session.model);
    let vision: { client: Client; model: ModelInfo } | undefined;
    if (settings.vision) {
      try {
        const vm = d.model(settings.vision);
        vision = { client: d.clientFor(vm), model: vm };
      } catch {
        // The picture model is gone (provider removed): the task's model reads pictures.
      }
    }
    const holder: { l?: Live } = {};
    const agent = new OfficeAgent({
      client: d.clientFor(m),
      model: m,
      items: resumed?.items,
      sandbox: box,
      budgetUsd: Number(o.budget) > 0 ? Number(o.budget) : undefined, // no limit unless set under 高级设置 (0.5.0)
      vision,
      web: settings.web ? { service: d.webFor(m) } : undefined,
      notes: readNotes() || undefined,
      remember: (fact) => {
        fs.mkdirSync(STUDIO_HOME(), { recursive: true });
        fs.appendFileSync(notesFile(), `${readNotes() ? "\n" : ""}- ${fact}`);
      },
      exportPdf: (file) => exportPdf(holder.l!, file),
      organize: settings.organize ? (ops, reason) => organize(holder.l!, id, ops, reason) : undefined,
      ask: (q) =>
        new Promise<string>((resolve) => {
          const reqId = `q${++seq}`;
          asks.set(reqId, resolve);
          send("office:ask", { id, reqId, ...q });
        }),
      onBudget: (spent) =>
        new Promise<boolean>((resolve) => {
          const reqId = `b${++seq}`;
          budgets.set(reqId, resolve);
          send("office:budget", { id, reqId, spent });
        }),
      onEvent: (event: OfficeEvent) => send("office:event", { id, event }),
    });
    // Continuing: later versions of a deliverable go to the same output folder, under the same names.
    const written = new Map<string, string>();
    for (const out of resumed?.outputs ?? []) written.set(`/work/out/${out.name.replace(/\\/g, "/")}`, out.path);
    const l: Live = { session, agent, box, folder, inputs: files, outDir: resumed?.outDir ?? null, written, abort: null, savedUsd: 0 };
    holder.l = l;
    sessions.set(id, l);
    d.owner(id, true);
    return {
      id,
      folder,
      model: session.model,
      title: session.title,
      items: session.items,
      outputs: session.outputs ?? [],
      outDir: session.outDir ?? null,
      cost: session.costUsd,
      usage: session.usage,
      files: [...files.keys()].map((p) => p.replace(/^\/work\/in\/[^/]+\//, "")),
      bytes: total,
      skipped,
      startMs: box.startMs,
      office: { web: !!settings.web, organize: !!settings.organize, vision: settings.vision ?? null, changes: (settings.changes ?? []).map((c) => ({ stamp: c.stamp, count: c.ops.length, undone: !!c.undone })) },
    };
  });

  d.handle("office:send", async (id: string, text: string) => {
    const l = live(id);
    if (l.abort) throw new Error("上一个任务还在进行");
    l.abort = new AbortController();
    let answer = "";
    let stopped: string | null = null;
    try {
      answer = await l.agent.send(String(text), l.abort.signal);
    } catch (e) {
      if (e instanceof Stopped || l.abort.signal.aborted) stopped = (e as Error).message || "已停止";
      else throw e;
    } finally {
      l.abort = null;
    }
    const outputs = await saveOutputs(l);
    save(l, outputs);
    return { answer, stopped, usd: l.session.costUsd, outputs, outDir: l.outDir, guard: l.agent.guardLog.at(-1) ?? null };
  });

  /** A pasted screenshot: kept for this task only (not in the user's folder) and given to the sandbox. */
  d.handle("office:add-image", async (id: string, img: { mime: string; data: string }) => {
    const l = live(id);
    if (!IMAGE_MIME.test(String(img?.mime))) throw new Error("只能粘贴图片");
    const bytes = Buffer.from(String(img.data), "base64");
    if (bytes.length > 20 * 1024 * 1024) throw new Error("图片太大（超过 20 MB）");
    const ext = ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/bmp": "bmp" } as Record<string, string>)[img.mime] ?? "png";
    const dir = pasteDir(l.session.id);
    fs.mkdirSync(dir, { recursive: true });
    let name = `截图-${stampNow().slice(11)}.${ext}`;
    for (let n = 2; fs.existsSync(path.join(dir, name)); n++) name = `截图-${stampNow().slice(11)}-${n}.${ext}`;
    fs.writeFileSync(path.join(dir, name), bytes);
    const sandboxPath = `/work/in/${path.basename(l.folder) || "文件"}/${PASTE_DIR}/${name}`;
    l.inputs.set(sandboxPath, path.join(dir, name));
    await l.box.write(sandboxPath, new Uint8Array(bytes));
    return `${PASTE_DIR}/${name}`;
  });

  /** Preview of a deliverable of this task (docs/18): the page, and how many pages a deck has. */
  d.handle("office:preview", async (id: string, file: string) => {
    const l = live(id);
    const p = path.resolve(String(file));
    if (!l.outDir || !p.startsWith(path.resolve(l.outDir) + path.sep)) throw new Error("只能预览这个任务生成的文件");
    const rel = path.relative(l.outDir, p).split(path.sep).join("/");
    const inBox = `/work/out/${rel}`;
    const have = await l.box.files("/work/out");
    let src = inBox;
    if (!have[inBox]) {
      // A deliverable from before this task was reopened: read it from disk.
      src = `/tmp/preview/${path.basename(p)}`;
      await l.box.write(src, new Uint8Array(fs.readFileSync(p)));
    }
    const data = await previewData(l, src);
    return { html: previewHtml(data, path.basename(p)), pages: previewPages(data), kind: data.kind, report: path.basename(rel).replace(/\.(pptx|docx)$/i, "") };
  });

  /** 「导出 PDF」 button: a PDF copy of one deliverable, without asking the model. */
  d.handle("office:export-pdf", async (id: string, file: string) => {
    const l = live(id);
    if (l.abort) throw new Error("任务进行中，等它结束再导出");
    const p = path.resolve(String(file));
    if (!l.outDir || !p.startsWith(path.resolve(l.outDir) + path.sep)) throw new Error("只能导出这个任务生成的文件");
    const rel = path.relative(l.outDir, p).split(path.sep).join("/");
    const inBox = `/work/out/${rel}`;
    if (!(await l.box.files("/work/out"))[inBox]) await l.box.write(inBox, new Uint8Array(fs.readFileSync(p)));
    const msg = await exportPdf(l, rel);
    if (!msg.startsWith("已生成")) throw new Error(msg.replace(/^导出失败：/, ""));
    const outputs = await saveOutputs(l);
    save(l, outputs);
    return { outputs, outDir: l.outDir, message: msg };
  });

  d.handle("office:organize-answer", (reqId: string, ok: boolean) => {
    approvals.get(String(reqId))?.(!!ok);
    approvals.delete(String(reqId));
  });
  d.handle("office:undo", (id: string, stamp: string) => {
    const l = live(id);
    const c = l.session.office?.changes?.find((x) => x.stamp === String(stamp));
    if (!c || c.undone) throw new Error("没有这次改动，或已经撤销过");
    if (l.abort) throw new Error("任务进行中，等它结束再撤销");
    const report = undoChanges(l.folder, c.ops, path.join(l.folder, OUTPUT_DIR, BACKUP_DIR, stamp, "撤销时移走的文件"));
    c.undone = true;
    // The model should know the folder is back as it was.
    l.agent.items.push({ type: "user", text: `（系统通知：用户撤销了 ${stamp} 的文件整理：${report.join("；")}）` }, { type: "assistant", text: "好的，已知晓。" });
    save(l, []);
    return report;
  });

  d.handle("office:answer", (reqId: string, answer: string) => {
    asks.get(String(reqId))?.(String(answer ?? ""));
    asks.delete(String(reqId));
  });
  d.handle("office:budget-answer", (reqId: string, go: boolean) => {
    budgets.get(String(reqId))?.(!!go);
    budgets.delete(String(reqId));
  });
  d.handle("office:abort", (id: string) => {
    live(id).abort?.abort();
    // A pending folder-change approval must not keep the task waiting.
    refuseAll();
  });
  async function close(id: string) {
    const l = sessions.get(id);
    if (!l) return;
    l.abort?.abort();
    refuseAll();
    await l.box.close();
    sessions.delete(id);
    d.owner(id, false);
  }
  d.handle("office:close", (id: string) => close(String(id)));

  // Open / show only files this app wrote (or the output folder itself).
  const ours = (p: string) =>
    [...sessions.values()].some((l) => l.outDir && path.resolve(String(p)).startsWith(path.resolve(l.outDir))) ||
    listSessions(undefined, "office").some((s) => s.outDir && path.resolve(String(p)).startsWith(path.resolve(s.outDir)));
  d.handle("office:open", (p: string) => {
    if (!ours(p)) throw new Error("只能打开 Tokenly 生成的文件");
    return shell.openPath(String(p));
  });
  d.handle("office:show", (p: string) => {
    if (!ours(p)) throw new Error("只能打开 Tokenly 生成的文件");
    shell.showItemInFolder(String(p));
  });
  /** Closing a window stops its tasks (main.ts). */
  return { close };
}
