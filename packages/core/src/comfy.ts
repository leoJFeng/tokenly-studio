/**
 * ComfyUI workflows in 「创作」 (docs/15 §B): the user exports a workflow from ComfyUI (工作流 → 导出（API）),
 * Studio finds where the prompt, the reference picture, the seeds and the size go, and runs it like any other
 * model: fill the inputs, submit to ComfyUI's own HTTP API (/prompt, /history, /view, /upload/image), fetch
 * the results. Nothing else about the graph is changed, and Studio never edits it.
 *
 * Works with a ComfyUI on this computer or one the user hosts; with a key, both Authorization: Bearer and
 * X-API-Key are sent (Comfy Cloud takes X-API-Key under https://cloud.comfy.org/api: written from its
 * documentation, not tried — it needs a paid plan).
 */
import type { Aspect, MediaFile, MediaKind, MediaTarget } from "./media.ts";

export type ComfyNode = { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } };
export type ComfyGraph = Record<string, ComfyNode>;
/** Where an input goes: [node id, input name]. */
export type Slot = [string, string];
export type ComfyWorkflow = {
  kind: MediaKind;
  graph: ComfyGraph;
  prompt?: Slot;
  image?: Slot;
  seeds?: Slot[];
  /** [node, width input, height input]: set from the picked aspect, keeping the workflow's pixel count. */
  size?: [string, string, string];
};
export type ComfyAnalysis = { workflow: ComfyWorkflow; notes: string[]; prompts: { slot: Slot; label: string; text: string }[] };

const TEXT_KEYS = ["text", "prompt", "positive_prompt", "text_g", "text_l", "string"];
const VIDEO_OUT = /^(SaveVideo|SaveWEBM|SaveAnimatedWEBP|SaveAnimatedPNG|VHS_VideoCombine|TokenlyVideo|CreateVideo)$/;
const IMAGE_OUT = /^(SaveImage|PreviewImage|Image Save|SaveImageWebsocket)$/;
const isLink = (v: unknown): v is [string, number] => Array.isArray(v) && v.length === 2 && typeof v[1] === "number";
const label = (g: ComfyGraph, id: string) => `节点 ${id}（${g[id]._meta?.title || g[id].class_type}）`;

/** Checks an exported workflow and finds its inputs. Throws with a message for the user when it cannot be used. */
export function analyzeWorkflow(raw: unknown): ComfyAnalysis {
  let g = raw as Record<string, unknown>;
  if (!g || typeof g !== "object" || Array.isArray(g)) throw new Error("不是 ComfyUI 工作流文件");
  if (Array.isArray(g.nodes) && Array.isArray(g.links))
    throw new Error("这是 ComfyUI 界面格式的工作流。请在 ComfyUI 菜单「工作流 → 导出（API）」另存一份，再导入那个文件。");
  if (g.prompt && typeof g.prompt === "object" && !("class_type" in (g.prompt as object))) g = g.prompt as Record<string, unknown>;
  const graph: ComfyGraph = {};
  for (const [id, n] of Object.entries(g)) {
    const node = n as ComfyNode;
    if (!node || typeof node.class_type !== "string" || typeof node.inputs !== "object" || !node.inputs) throw new Error("不是 ComfyUI 的 API 格式工作流（每个节点要有 class_type 和 inputs）");
    graph[id] = { class_type: node.class_type, inputs: node.inputs, ...(node._meta ? { _meta: node._meta } : {}) };
  }
  if (!Object.keys(graph).length) throw new Error("工作流是空的");

  // Text inputs, and which of them feed a sampler's positive / negative side.
  const textSlot = (id: string): Slot | null => {
    const k = TEXT_KEYS.find((k) => typeof graph[id]?.inputs[k] === "string");
    return k ? [id, k] : null;
  };
  const feeding = (side: "positive" | "negative") => {
    const out = new Set<string>();
    const walk = (id: string, depth: number) => {
      if (!graph[id] || depth > 6 || out.has(id)) return;
      out.add(id);
      for (const v of Object.values(graph[id].inputs)) if (isLink(v)) walk(String(v[0]), depth + 1);
    };
    for (const n of Object.values(graph)) if (isLink(n.inputs[side])) walk(String((n.inputs[side] as [string, number])[0]), 0);
    return out;
  };
  const pos = feeding("positive");
  const neg = feeding("negative");
  const prompts = Object.keys(graph)
    .map((id) => textSlot(id))
    .filter((s): s is Slot => !!s)
    .map((slot) => ({ slot, label: `${label(graph, slot[0])} 的 ${slot[1]}${neg.has(slot[0]) && !pos.has(slot[0]) ? "（反向提示词）" : ""}`, text: String(graph[slot[0]].inputs[slot[1]]) }));
  const prompt =
    prompts.find((p) => pos.has(p.slot[0]) && !neg.has(p.slot[0])) ??
    prompts.find((p) => /positive|正向|prompt/i.test(graph[p.slot[0]]._meta?.title ?? "") || p.slot[1] === "prompt") ??
    prompts.find((p) => !neg.has(p.slot[0]));

  const imageId = Object.keys(graph).find((id) => graph[id].class_type === "LoadImage" && typeof graph[id].inputs.image === "string");
  const seeds: Slot[] = [];
  for (const [id, n] of Object.entries(graph)) for (const k of ["seed", "noise_seed"]) if (typeof n.inputs[k] === "number") seeds.push([id, k]);
  const sizeId = Object.keys(graph).find((id) => /Empty.*(Latent|Image)/.test(graph[id].class_type) && typeof graph[id].inputs.width === "number" && typeof graph[id].inputs.height === "number");
  const outs = Object.values(graph).map((n) => n.class_type);
  const kind: MediaKind = outs.some((c) => VIDEO_OUT.test(c)) ? "video" : "image";

  const workflow: ComfyWorkflow = {
    kind,
    graph,
    ...(prompt ? { prompt: prompt.slot } : {}),
    ...(imageId ? { image: [imageId, "image"] as Slot } : {}),
    ...(seeds.length ? { seeds } : {}),
    ...(sizeId ? { size: [sizeId, "width", "height"] as [string, string, string] } : {}),
  };
  const notes = [
    prompt ? `提示词填到 ${prompt.label}` : "没找到提示词输入：运行时只能用工作流里原本的设置",
    imageId ? `参考图 / 首帧放进 ${label(graph, imageId)}` : "没有 LoadImage 节点：不能放参考图",
    seeds.length ? `随机种子 ${seeds.length} 处：每次运行换一个，才会出新结果` : "没有随机种子：同样的输入，ComfyUI 可能直接返回上次的结果",
    sizeId ? `画幅：按选择的比例调整 ${label(graph, sizeId)} 的宽高（像素数不变）` : "没有空白画布节点：画幅由工作流自己决定",
    kind === "video" ? "输出：视频" : outs.some((c) => IMAGE_OUT.test(c)) ? "输出：图片" : "没找到保存节点（SaveImage 等）：可能拿不到结果",
  ];
  return { workflow, notes, prompts };
}

/** The workflow with this run's inputs filled in. */
export function fillWorkflow(w: ComfyWorkflow, input: { prompt: string; aspect?: Aspect; image?: string }, rand = Math.random): ComfyGraph {
  const g: ComfyGraph = structuredClone(w.graph);
  const set = ([id, k]: Slot, v: unknown) => {
    if (g[id]) g[id].inputs[k] = v;
  };
  if (w.prompt && input.prompt.trim()) set(w.prompt, input.prompt);
  if (w.image && input.image) set(w.image, input.image);
  // Below 2^31: some custom nodes cap seed at a 32-bit int, and ComfyUI rejects the whole prompt past a node's max.
  for (const s of w.seeds ?? []) set(s, Math.floor(rand() * 2 ** 31));
  if (w.size && input.aspect && g[w.size[0]]) {
    const n = g[w.size[0]].inputs;
    const area = Number(n[w.size[1]]) * Number(n[w.size[2]]);
    const [a, b] = input.aspect.split(":").map(Number);
    const r64 = (x: number) => Math.max(64, Math.round(x / 64) * 64);
    n[w.size[1]] = r64(Math.sqrt((area * a) / b));
    n[w.size[2]] = r64(Math.sqrt((area * b) / a));
  }
  return g;
}

// ── ComfyUI's HTTP API ───────────────────────────────────────────
const root = (t: MediaTarget) => t.client.baseUrl.replace(/\/+$/, "");
const name = (t: MediaTarget) => t.client.provider ?? "ComfyUI";
const headers = (t: MediaTarget): Record<string, string> => (t.client.key ? { Authorization: `Bearer ${t.client.key}`, "X-API-Key": t.client.key } : {});

async function req<T>(t: MediaTarget, path: string, init: { body?: unknown; form?: FormData; signal?: AbortSignal; timeout?: number } = {}): Promise<T> {
  const f = t.client.fetch ?? fetch;
  let r: Response;
  try {
    r = await f(`${root(t)}${path}`, {
      method: init.body !== undefined || init.form ? "POST" : "GET",
      headers: { ...headers(t), ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
      signal: AbortSignal.any([AbortSignal.timeout(init.timeout ?? 60_000), ...(init.signal ? [init.signal] : [])]),
    });
  } catch (e) {
    if (init.signal?.aborted) throw new Error("已取消");
    throw new Error(`${name(t)} 连接失败：${(e as Error).message}。ComfyUI 开着吗？地址是 ${root(t)} 吗？`);
  }
  const text = await r.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text);
  } catch {}
  if (!r.ok) throw new Error(`${name(t)}：${r.status} ${comfyError(j) || text.slice(0, 300)}`);
  return j as T;
}

/** ComfyUI's validation errors, per node (a missing model file or custom node shows up here). */
function comfyError(j: Record<string, unknown>): string {
  const e = j.error as { message?: string; details?: string } | undefined;
  const parts: string[] = [];
  if (e?.message) parts.push(e.message + (e.details ? `：${e.details}` : ""));
  for (const [id, n] of Object.entries((j.node_errors ?? {}) as Record<string, { class_type?: string; errors?: { message?: string; details?: string }[] }>))
    for (const x of n.errors ?? []) parts.push(`节点 ${id}（${n.class_type ?? ""}）${x.message ?? ""}${x.details ? `：${x.details}` : ""}`);
  return parts.join("；").slice(0, 600);
}

/** ComfyUI's version (for 「测试连接」). */
export async function comfyCheck(t: MediaTarget): Promise<string> {
  const j = await req<{ system?: { comfyui_version?: string } }>(t, "/system_stats", { timeout: 10_000 });
  return j.system?.comfyui_version ?? "已连接";
}

/** Puts a picture into ComfyUI's input folder; returns the name LoadImage takes. */
export async function comfyUpload(t: MediaTarget, f: MediaFile, signal?: AbortSignal): Promise<string> {
  const form = new FormData();
  const ext = f.mime.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
  form.append("image", new Blob([new Uint8Array(f.data)], { type: f.mime }), `tokenly-${Date.now()}.${ext}`);
  form.append("overwrite", "true");
  const j = await req<{ name: string; subfolder?: string }>(t, "/upload/image", { form, signal });
  return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
}

const workflowOf = (t: MediaTarget, model: string) => {
  const w = t.workflows?.[model];
  if (!w) throw new Error(`${name(t)}：找不到工作流「${model}」，请在「服务商」里重新导入`);
  return w;
};

/** Queues a run of workflow `model`; returns ComfyUI's prompt id. */
export async function comfySubmit(t: MediaTarget, model: string, input: { prompt: string; aspect?: Aspect; image?: MediaFile }, signal?: AbortSignal): Promise<string> {
  const w = workflowOf(t, model);
  const image = input.image && w.image ? await comfyUpload(t, input.image, signal) : undefined;
  const j = await req<{ prompt_id?: string }>(t, "/prompt", { body: { prompt: fillWorkflow(w, { ...input, image }), client_id: "tokenly-studio" }, signal });
  if (!j.prompt_id) throw new Error(`${name(t)} 没有返回任务编号`);
  return j.prompt_id;
}

type HistoryEntry = { status?: { status_str?: string; completed?: boolean; messages?: [string, Record<string, unknown>][] }; outputs?: Record<string, Record<string, unknown>> };
export type ComfyStatus = { state: "running" } | { state: "failed"; error: string } | { state: "done"; urls: string[] };

/** Where a run is; when done, the result files (output folder only, not previews). */
export async function comfyStatus(t: MediaTarget, id: string, signal?: AbortSignal): Promise<ComfyStatus> {
  const j = await req<Record<string, HistoryEntry>>(t, `/history/${encodeURIComponent(id)}`, { signal });
  const h = j[id];
  if (!h) return { state: "running" };
  if (h.status?.status_str === "error") {
    const m = h.status.messages?.find((x) => x[0] === "execution_error")?.[1] as { exception_message?: string; node_type?: string; node_id?: string } | undefined;
    return { state: "failed", error: `${name(t)}：${m ? `节点 ${m.node_id ?? ""}（${m.node_type ?? ""}）出错：${String(m.exception_message ?? "").trim()}` : "运行出错"}` };
  }
  if (h.status && !h.status.completed && h.status.status_str !== "success") return { state: "running" };
  const urls: string[] = [];
  for (const out of Object.values(h.outputs ?? {}))
    for (const v of Object.values(out))
      if (Array.isArray(v))
        for (const f of v as { filename?: string; subfolder?: string; type?: string }[])
          if (f?.filename && f.type === "output") urls.push(`${root(t)}/view?${new URLSearchParams({ filename: f.filename, subfolder: f.subfolder ?? "", type: "output" })}`);
  if (!urls.length) return { state: "failed", error: `${name(t)}：运行完成，但没有保存任何文件（工作流里要有 SaveImage / SaveVideo 这类保存节点）` };
  return { state: "done", urls };
}

/** Stops a run: takes it out of the queue, and interrupts it if the GPU is on it now. Best effort, never throws. */
export async function comfyCancel(t: MediaTarget, id: string): Promise<void> {
  await req(t, "/queue", { body: { delete: [id] }, timeout: 10_000 }).catch(() => {});
  const q = await req<{ queue_running?: unknown[][] }>(t, "/queue", { timeout: 10_000 }).catch(() => null);
  if (q?.queue_running?.some((x) => x[1] === id)) await req(t, "/interrupt", { body: { prompt_id: id }, timeout: 10_000 }).catch(() => {});
}

/** Runs a picture workflow `n` times (one after another: one GPU) and waits for each. */
export async function comfyImages(t: MediaTarget, model: string, input: { prompt: string; aspect?: Aspect; refs?: MediaFile[]; n?: number }, signal?: AbortSignal, poll = 1000, maxMs = 30 * 60_000): Promise<string[]> {
  const urls: string[] = [];
  for (let k = 0; k < Math.max(1, input.n ?? 1); k++) {
    const id = await comfySubmit(t, model, { prompt: input.prompt, aspect: input.aspect, image: input.refs?.[0] }, signal);
    const start = Date.now();
    for (;;) {
      if (signal?.aborted) {
        await comfyCancel(t, id); // otherwise ComfyUI keeps the GPU busy on a picture nobody waits for
        throw new Error("已取消");
      }
      const s = await comfyStatus(t, id).catch((e: Error) => (signal?.aborted ? { state: "running" as const } : Promise.reject(e)));
      if (s.state === "done") {
        urls.push(...s.urls);
        break;
      }
      if (s.state === "failed") throw new Error(s.error);
      if (Date.now() - start > maxMs) throw new Error(`${name(t)}：${Math.round(maxMs / 60_000)} 分钟还没跑完，可以在 ComfyUI 里查看队列`);
      await new Promise((r) => setTimeout(r, poll));
    }
  }
  return urls;
}
