/**
 * 「创作」(docs/13) in the main process: the picture and video models of Tokenly and of the user's own
 * providers, generating, the history on this computer, looking after videos still being made (also
 * after a restart), and the coding agent's picture model. Basic calls only: whatever the key's
 * models do, nothing more (user 2026-12-07).
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, dialog, net, protocol, shell, type BrowserWindow } from "electron";
import {
  creationsDir,
  deleteCreation,
  exportCreations,
  fileForExport,
  fetchVideo,
  comfyCancel,
  editPrompt,
  generateImage,
  listCreations,
  loadProviders,
  newCreationId,
  parseRef,
  modelRef,
  providerMedia,
  providerTarget,
  saveCreation,
  storeFiles,
  submitVideo,
  videoStatus,
  ASPECTS,
  type AgentImage,
  type Aspect,
  type Client,
  type Creation,
  type MediaFile,
  type MediaKind,
  type MediaTarget,
  type TokenlyImageModel,
  type TokenlyVideoModel,
} from "@tokenly-studio/core";

export const MEDIA_SCHEME = "tkmedia";

type Deps = {
  handle: (channel: string, fn: (...args: never[]) => unknown) => void;
  send: (channel: string, payload: unknown) => void;
  win: () => BrowserWindow | null;
  /** Tokenly's API with the signed-in key, or null when not signed in. */
  tokenly: () => Client | null;
  /** Tokenly's picture and video models (from its catalog). */
  tokenlyMedia: () => { images: TokenlyImageModel[]; videos: TokenlyVideoModel[] };
};

/** One picture or video model as the page lists it. */
export type MediaModel = {
  id: string;
  name: string;
  kind: MediaKind;
  /** "tokenly" or the provider id; `sourceName` for the group label and the bill. */
  source: string;
  sourceName: string;
  /** Tokenly's options and prices (videos), or the typical price of a picture. */
  tokenly?: TokenlyVideoModel | TokenlyImageModel;
};

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime" };
const POLL_MS = 10_000;
/** A video not finished after this long is given up (DashScope task ids last 24 h, Tokenly cancels at 30 min). */
const GIVE_UP_MS = 24 * 3600_000;

export function registerCreate(d: Deps) {
  /** Files the page may use as inputs: picked in the dialog this session, or made here. */
  const picked = new Set<string>();
  const allowed = (p: string) => picked.has(p) || path.dirname(path.resolve(p)) === path.join(creationsDir(), "files");

  // The page shows pictures and videos through tkmedia://f/<name>, only from the history folder.
  app.whenReady().then(() =>
    protocol.handle(MEDIA_SCHEME, (req) => {
      const name = decodeURIComponent(new URL(req.url).pathname.replace(/^\/+/, ""));
      const file = path.join(creationsDir(), "files", path.basename(name));
      if (!fs.existsSync(file)) return new Response("not found", { status: 404 });
      return net.fetch(pathToFileURL(file).toString(), { headers: req.headers });
    }),
  );
  const view = (c: Creation) => ({ ...c, urls: c.files.map((f) => `${MEDIA_SCHEME}://f/${encodeURIComponent(path.basename(f))}`), inputUrls: (c.inputs ?? []).map((f) => `${MEDIA_SCHEME}://f/${encodeURIComponent(path.basename(f))}`) });

  function models(): MediaModel[] {
    const out: MediaModel[] = [];
    if (d.tokenly()) {
      const m = d.tokenlyMedia();
      for (const x of m.images) out.push({ id: x.id, name: x.name, kind: "image", source: "tokenly", sourceName: "Tokenly", tokenly: x });
      for (const x of m.videos) out.push({ id: x.id, name: x.name, kind: "video", source: "tokenly", sourceName: "Tokenly", tokenly: x });
    }
    for (const p of loadProviders())
      for (const kind of ["image", "video"] as const) for (const m of providerMedia(p, kind)) out.push({ id: modelRef(p.id, m), name: m, kind, source: p.id, sourceName: p.name, ...(p.workflows?.[m] ? { comfy: { prompt: !!p.workflows[m].prompt, image: !!p.workflows[m].image, size: !!p.workflows[m].size } } : {}) });
    return out;
  }

  /** Where a model's requests go, and its name upstream. */
  function target(id: string): { t: MediaTarget; model: string; source: string; name: string } {
    const ref = parseRef(id);
    if (ref) {
      const p = loadProviders().find((x) => x.id === ref.provider);
      if (!p) throw new Error("这个模型所在的服务商已删除");
      return { t: providerTarget(p), model: ref.model, source: p.name, name: ref.model };
    }
    const c = d.tokenly();
    if (!c) throw new Error("请先登录 Tokenly，或在「服务商」里添加支持生图 / 视频的平台");
    const m = models().find((x) => x.id === id);
    return { t: { client: c, image: "openai", video: "openai", tokenly: true }, model: id, source: "Tokenly", name: m?.name ?? id };
  }

  const readInput = (p: string): MediaFile => {
    const abs = path.resolve(String(p));
    if (!allowed(abs)) throw new Error("只能用「添加图片」选的文件或作品里的图片");
    const mime = MIME[path.extname(abs).toLowerCase()];
    if (!mime?.startsWith("image/")) throw new Error("参考图只能是 png、jpg 或 webp");
    const data = fs.readFileSync(abs);
    if (data.length > 10 * 1024 * 1024) throw new Error("图片不能超过 10 MB");
    return { data, mime };
  };
  const aspectOf = (a: unknown): Aspect => (ASPECTS.includes(a as Aspect) ? (a as Aspect) : "1:1");

  d.handle("create:models", () => ({ models: models(), signedIn: !!d.tokenly() }));
  d.handle("create:list", () => listCreations().map(view));
  d.handle("create:pick-images", async () => {
    const w = d.win();
    if (!w) return [];
    const r = await dialog.showOpenDialog(w, { title: "选择图片", properties: ["openFile", "multiSelections"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }] });
    if (r.canceled) return [];
    for (const f of r.filePaths) picked.add(path.resolve(f));
    return r.filePaths.map((f) => ({ path: path.resolve(f), name: path.basename(f), dataUrl: `data:${MIME[path.extname(f).toLowerCase()] ?? "image/png"};base64,${fs.readFileSync(f).toString("base64")}` }));
  });

  d.handle("create:image", async (o: { model: string; prompt: string; aspect: Aspect; n?: number; quality?: "low" | "medium" | "high"; refs?: string[]; edit?: boolean }) => {
    const prompt = String(o.prompt ?? "").trim();
    const edit = !!o.edit;
    if (!prompt) throw new Error(edit ? "请描述要怎么改" : "请写提示词");
    if (edit && !o.refs?.length) throw new Error("请先选要修改的图片");
    const { t, model, source, name } = target(String(o.model));
    // 「P图」: one picture, changed as described (docs/29).
    const refs = (o.refs ?? []).slice(0, edit ? 1 : 4).map(readInput);
    const id = newCreationId();
    const inputs = refs.length ? storeFiles(id, refs, "-in") : undefined;
    const base: Creation = { id, kind: "image", createdAt: Date.now(), prompt, model: String(o.model), modelName: name, source, aspect: aspectOf(o.aspect), status: "running", files: [], ...(inputs ? { inputs } : {}), ...(edit ? { edit } : {}) };
    try {
      const r = await generateImage(t, model, { prompt: edit ? editPrompt(prompt) : prompt, aspect: base.aspect, n: o.n, refs, ...(t.tokenly && o.quality ? { quality: o.quality } : {}) });
      const c = saveCreation({ ...base, status: "done", files: storeFiles(id, r.files), ...(r.costUsd !== undefined ? { costUsd: r.costUsd } : {}), ...(r.providerCost !== undefined ? { providerCost: r.providerCost } : {}), ...(r.failed ? { error: `${r.failed} 张没生成：${r.firstError}` } : {}) });
      return view(c);
    } catch (e) {
      return view(saveCreation({ ...base, status: "failed", error: (e as Error).message }));
    }
  });

  d.handle("create:video", async (o: { model: string; prompt: string; aspect: Aspect; resolution?: string; seconds?: number; audio?: boolean; image?: string }) => {
    const prompt = String(o.prompt ?? "").trim();
    if (!prompt) throw new Error("请写提示词");
    const { t, model, source, name } = target(String(o.model));
    const image = o.image ? readInput(o.image) : undefined;
    const id = newCreationId();
    const inputs = image ? storeFiles(id, [image], "-in") : undefined;
    const seconds = Number(o.seconds) > 0 ? Number(o.seconds) : undefined;
    const base: Creation = { id, kind: "video", createdAt: Date.now(), prompt, model: String(o.model), modelName: name, source, aspect: aspectOf(o.aspect), status: "running", files: [], ...(o.resolution ? { resolution: String(o.resolution) } : {}), ...(seconds ? { seconds } : {}), ...(typeof o.audio === "boolean" ? { audio: o.audio } : {}), ...(inputs ? { inputs } : {}) };
    try {
      const s = await submitVideo(t, model, { prompt, aspect: base.aspect, resolution: base.resolution, seconds, audio: base.audio, image });
      const c = saveCreation({ ...base, remoteId: s.remoteId, ...(s.costUsd !== undefined ? { costUsd: s.costUsd } : {}) });
      schedule();
      return view(c);
    } catch (e) {
      return view(saveCreation({ ...base, status: "failed", error: (e as Error).message }));
    }
  });

  d.handle("create:delete", (id: string) => {
    // A ComfyUI video still running: stop it there too, so the GPU is freed.
    const c = listCreations().find((x) => x.id === String(id));
    if (c?.status === "running" && c.remoteId) {
      try {
        const { t } = target(c.model);
        if (t.video === "comfyui") void comfyCancel(t, c.remoteId);
      } catch {}
    }
    deleteCreation(String(id));
    return listCreations().map(view);
  });
  d.handle("create:save-as", async (id: string, index = 0) => {
    const c = listCreations().find((x) => x.id === String(id));
    const f = c?.files[Number(index) || 0];
    const w = d.win();
    if (!f || !w) return null;
    const r = await dialog.showSaveDialog(w, { defaultPath: path.join(app.getPath("downloads"), path.basename(f)) });
    if (r.canceled || !r.filePath) return null;
    // PNGs leave with their prompt and settings inside (docs/15 §C).
    fs.writeFileSync(r.filePath, fileForExport(c, f));
    return r.filePath;
  });
  /** All finished creations of one kind (or the given ids) into a new folder with manifest.json. */
  d.handle("create:export", async (o: { kind?: "image" | "video"; ids?: string[] }) => {
    const w = d.win();
    if (!w) return null;
    const ids = Array.isArray(o?.ids) ? new Set(o.ids.map(String)) : null;
    const list = listCreations().filter((c) => c.status === "done" && (ids ? ids.has(c.id) : !o?.kind || c.kind === o.kind));
    if (!list.length) throw new Error("没有可导出的作品");
    const dev = !app.isPackaged && process.env.STUDIO_DEV_FOLDER; // UI tests: no native dialog
    const r = dev ? { canceled: false, filePaths: [dev] } : await dialog.showOpenDialog(w, { title: "选择导出到哪个文件夹（会在里面新建一个「Tokenly创作-时间」文件夹）", defaultPath: app.getPath("downloads"), properties: ["openDirectory", "createDirectory"] });
    if (r.canceled || !r.filePaths[0]) return null;
    const out = exportCreations(list, r.filePaths[0]);
    if (!dev) shell.showItemInFolder(path.join(out.folder, "manifest.json"));
    return out;
  });
  d.handle("create:show", (id: string, index = 0) => {
    const f = listCreations().find((x) => x.id === String(id))?.files[Number(index) || 0];
    if (f) shell.showItemInFolder(f);
  });

  // ── Videos still being made: look every POLL_MS, download when done, tell the page ──
  let timer: NodeJS.Timeout | null = null;
  let busy = false;
  function schedule() {
    if (!timer) timer = setTimeout(poll, POLL_MS);
  }
  async function poll() {
    timer = null;
    if (busy) return schedule();
    busy = true;
    try {
      const running = listCreations().filter((c) => c.kind === "video" && c.status === "running" && c.remoteId);
      for (const c of running) {
        let next: Creation | null = null;
        try {
          const { t } = target(c.model);
          const s = await videoStatus(t, c.remoteId!);
          const cost = s.costUsd !== undefined ? { costUsd: s.costUsd } : {};
          if (s.state === "done") next = { ...c, ...cost, status: "done", files: storeFiles(c.id, [await fetchVideo(t, s.url!)]) };
          else if (s.state === "failed") next = { ...c, ...cost, status: "failed", error: s.error };
          else if (Date.now() - c.createdAt > GIVE_UP_MS) next = { ...c, status: "failed", error: "超过 24 小时没有完成，已停止查询" };
        } catch (e) {
          // Network trouble or a provider removed: try again later, give up after a day.
          if (Date.now() - c.createdAt > GIVE_UP_MS) next = { ...c, status: "failed", error: (e as Error).message };
        }
        if (next) d.send("create:changed", view(saveCreation(next)));
      }
      if (listCreations().some((c) => c.kind === "video" && c.status === "running" && c.remoteId)) schedule();
    } finally {
      busy = false;
    }
  }
  app.whenReady().then(() => setTimeout(poll, 2000));

  /** The coding agent's picture model (docs/13), or undefined when the id is not a picture model. */
  function agentImage(id: string | null | undefined): AgentImage | undefined {
    if (!id) return undefined;
    const m = models().find((x) => x.id === id && x.kind === "image");
    if (!m) return undefined;
    return {
      label: `${m.name}（${m.sourceName}）`,
      ...(m.source === "tokenly" ? { priceUsd: (m.tokenly as TokenlyImageModel | undefined)?.typical_usd ?? 0.05 } : {}),
      generate: (input, signal) => {
        const { t, model } = target(m.id);
        return generateImage(t, model, input, signal);
      },
    };
  }
  return { agentImage, models };
}
