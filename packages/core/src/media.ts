/**
 * 「创作」(docs/13): pictures and videos on Tokenly or on the user's own providers. Basic calls only
 * (user 2026-12-07: 「只要key模型支持的我们都支持，其他优化不做」): one adapter per API shape, not per
 * platform. A provider is base URL + key + which shape it speaks for pictures and for videos.
 *
 * Pictures: "openai" (/images/generations: OpenAI, Azure, Tokenly, 火山方舟 Seedream, 智谱 CogView, relays),
 *           "dashscope" (千问 Token Plan / 百炼 native multimodal-generation), "chat" (/chat/completions with
 *           modalities ["image"], OpenRouter).
 * Videos:   "openai" (/videos: Tokenly, Azure, relays), "dashscope" (video-synthesis + /tasks), "ark"
 *           (火山方舟 Seedance /contents/generations/tasks), "zhipu" (/videos/generations + /async-result).
 * Results come back as base64 or as links that expire: they are always downloaded at once.
 */
import { friendly, type Client } from "./api.ts";
import { comfyImages, comfyStatus, comfySubmit, type ComfyWorkflow } from "./comfy.ts";

export type MediaKind = "image" | "video";
export type ImageApi = "openai" | "dashscope" | "chat" | "comfyui";
export type VideoApi = "openai" | "dashscope" | "ark" | "zhipu" | "comfyui";
export type Aspect = "1:1" | "16:9" | "9:16" | "4:3" | "3:4";
export const ASPECTS: Aspect[] = ["1:1", "16:9", "9:16", "4:3", "3:4"];
export const IMAGE_APIS: ImageApi[] = ["openai", "dashscope", "chat", "comfyui"];
export const VIDEO_APIS: VideoApi[] = ["openai", "dashscope", "ark", "zhipu", "comfyui"];
/** Resolutions offered for providers whose models we do not know (Tokenly's come from its catalog). */
export const VIDEO_RESOLUTIONS = ["480P", "720P", "1080P"];

const VIDEO_RE = /(video|seedance|kling|happyhorse|happywan|hailuo|cogvideo|vidu|pixverse|runway|\bveo|sora|ltx|[-_.](t2v|i2v|r2v|s2v|kf2v)\b)/i;
const IMAGE_RE = /(image|seedream|flux|dall-?e|imagen|cogview|kolors|stable-diffusion|sdxl|ideogram|recraft|banana|midjourney)/i;
/** Picture or video model, from its name; null = something else (chat, speech, embeddings…). */
export function mediaKind(model: string): MediaKind | null {
  if (VIDEO_RE.test(model)) return "video";
  if (IMAGE_RE.test(model)) return "image";
  return null;
}

/** Which shapes a provider speaks, from its address (the user can change them in 「服务商」). */
export function defaultMediaApis(baseUrl: string): { image: ImageApi; video: VideoApi } {
  const h = hostOf(baseUrl);
  if (isComfyUrl(baseUrl)) return { image: "comfyui", video: "comfyui" };
  if (/dashscope|qianwenai|aliyuncs\.com/.test(h)) return { image: "dashscope", video: "dashscope" };
  if (/volces\.com|bytepluses\.com/.test(h)) return { image: "openai", video: "ark" };
  if (/bigmodel\.cn|(^|\.)z\.ai$/.test(h)) return { image: "openai", video: "zhipu" };
  if (/openrouter\.ai/.test(h)) return { image: "chat", video: "openai" };
  return { image: "openai", video: "openai" };
}
function hostOf(u: string) {
  try {
    return new URL(u).host.toLowerCase();
  } catch {
    return "";
  }
}

/** Where a request goes. `tokenly`: Tokenly's /v1 (its own fields: quality, cost_usd, aspect_ratio…). */
/** `workflows`: a ComfyUI provider's imported workflows by name (docs/15 §B). */
export type MediaTarget = { client: Client; image: ImageApi; video: VideoApi; tokenly?: boolean; workflows?: Record<string, ComfyWorkflow> };
export type MediaFile = { data: Buffer; mime: string };
export type ImageInput = { prompt: string; aspect: Aspect; n?: number; refs?: MediaFile[]; quality?: "low" | "medium" | "high" };
/** `failed`: pictures of the batch that did not come (the first one's error in `firstError`). */
export type ImageResult = { files: MediaFile[]; costUsd?: number; providerCost?: number; failed?: number; firstError?: string };
export type VideoInput = { prompt: string; aspect: Aspect; resolution?: string; seconds?: number; image?: MediaFile; audio?: boolean };
export type VideoStatus = { state: "running" | "done" | "failed"; url?: string; error?: string; costUsd?: number };

// Picture sizes per aspect. Families differ: Seedream wants at least 3,686,400 pixels; Tokenly multiples
// of 16; OpenAI's gpt-image three fixed sizes; qwen-image its recommended ones.
type Family = "openai" | "tokenly" | "ark" | "zhipu" | "dashscope";
const SIZES: Record<Family, Record<Aspect, [number, number]>> = {
  openai: { "1:1": [1024, 1024], "16:9": [1536, 1024], "9:16": [1024, 1536], "4:3": [1536, 1024], "3:4": [1024, 1536] },
  tokenly: { "1:1": [1024, 1024], "16:9": [1536, 864], "9:16": [864, 1536], "4:3": [1152, 864], "3:4": [864, 1152] },
  ark: { "1:1": [2048, 2048], "16:9": [2560, 1440], "9:16": [1440, 2560], "4:3": [2304, 1728], "3:4": [1728, 2304] },
  zhipu: { "1:1": [1024, 1024], "16:9": [1344, 768], "9:16": [768, 1344], "4:3": [1152, 864], "3:4": [864, 1152] },
  dashscope: { "1:1": [1328, 1328], "16:9": [1664, 928], "9:16": [928, 1664], "4:3": [1472, 1104], "3:4": [1104, 1472] },
};
function family(t: MediaTarget): Family {
  if (t.tokenly) return "tokenly";
  if (t.image === "dashscope") return "dashscope";
  const h = hostOf(t.client.baseUrl);
  if (/volces\.com|bytepluses\.com/.test(h)) return "ark";
  if (/bigmodel\.cn|(^|\.)z\.ai$/.test(h)) return "zhipu";
  return "openai";
}
export const imageSize = (t: MediaTarget, a: Aspect) => SIZES[family(t)][a];

/** Video frame size for APIs that take "WxH": the resolution's short side, the aspect's shape. */
export function videoSize(resolution: string, a: Aspect): [number, number] {
  const short = Number(/(\d{3,4})/.exec(resolution)?.[1] ?? 720);
  const [w, h] = a.split(":").map(Number);
  const even = (x: number) => Math.round(x / 2) * 2;
  return w >= h ? [even((short * w) / h), short] : [short, even((short * h) / w)];
}

const dataUrl = (f: MediaFile) => `data:${f.mime};base64,${f.data.toString("base64")}`;
const who = (t: MediaTarget) => (t.tokenly ? undefined : (t.client.provider ?? "服务商"));
const base = (t: MediaTarget) => t.client.baseUrl.replace(/\/+$/, "");
const origin = (t: MediaTarget) => new URL(t.client.baseUrl).origin;
const auth = (t: MediaTarget): Record<string, string> => (t.client.key ? { Authorization: `Bearer ${t.client.key}` } : {});

/** JSON request; an error reply becomes a message naming the provider (docs/11 rule 6). */
async function call<T>(t: MediaTarget, url: string, init: { method?: string; body?: unknown; form?: FormData; headers?: Record<string, string>; signal?: AbortSignal; timeout?: number } = {}): Promise<T> {
  const f = t.client.fetch ?? fetch;
  const headers: Record<string, string> = { ...auth(t), ...(t.client.headers ?? {}), ...(init.headers ?? {}) };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const signals = [AbortSignal.timeout(init.timeout ?? 300_000), ...(init.signal ? [init.signal] : [])];
  let r: Response;
  try {
    r = await f(url, { method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"), headers, body: init.form ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined), signal: AbortSignal.any(signals) });
  } catch (e) {
    if (init.signal?.aborted) throw new Error("已取消");
    throw new Error(`${who(t) ?? "Tokenly"} 连接失败：${(e as Error).message}`);
  }
  const text = await r.text();
  let j: Record<string, unknown> = {};
  try {
    j = JSON.parse(text);
  } catch {}
  if (!r.ok) throw new Error(friendly(r.status, errorText(j) || text.slice(0, 300), who(t)));
  // DashScope and some relays answer 200 with an error code inside.
  const inner = (j as { code?: unknown; message?: unknown }).code;
  if (typeof inner === "string" && inner && !/^(success|ok|0)$/i.test(inner) && (j as { message?: unknown }).message && !("output" in j) && !("data" in j))
    throw new Error(friendly(400, `${inner} ${String((j as { message?: unknown }).message)}`, who(t)));
  return j as T;
}
function errorText(j: Record<string, unknown>): string {
  const e = j.error as { message?: string; code?: string } | string | undefined;
  if (typeof e === "string") return e;
  if (e?.message) return e.message;
  if (typeof j.message === "string") return `${typeof j.code === "string" ? j.code + " " : ""}${j.message}`;
  return "";
}

/** A result link (they expire) or a data URL → bytes. */
export async function download(url: string, t?: MediaTarget, withKey = false, signal?: AbortSignal): Promise<MediaFile> {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
  if (m) return { mime: m[1], data: m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3])) };
  const f = t?.client.fetch ?? fetch;
  const r = await f(url, { headers: withKey && t ? auth(t) : {}, signal: AbortSignal.any([AbortSignal.timeout(300_000), ...(signal ? [signal] : [])]) });
  if (!r.ok) throw new Error(`下载结果失败（${r.status}）`);
  return { mime: (r.headers.get("content-type") ?? "").split(";")[0] || guessMime(url), data: Buffer.from(await r.arrayBuffer()) };
}
const guessMime = (u: string) => (/\.mp4(\?|$)/i.test(u) ? "video/mp4" : /\.jpe?g(\?|$)/i.test(u) ? "image/jpeg" : /\.webp(\?|$)/i.test(u) ? "image/webp" : /\.png(\?|$)/i.test(u) ? "image/png" : "application/octet-stream");

// ── Pictures ─────────────────────────────────────────────────────────
/**
 * 「P图」 (docs/29): the user's description of a change, as an instruction to change this one picture.
 * Edit endpoints (OpenAI, Tokenly) would follow the bare description; models that only take reference
 * pictures (Seedream, 千问, Gemini via chat) otherwise draw a new picture "like" it.
 */
export const editPrompt = (change: string) => `修改这张图片：${change.trim()}
除了上面要求修改的地方，保持原图的构图、主体、人物长相、文字和画风不变。`;

/**
 * Generates `n` pictures (1–4). One request per picture: not every API takes `n` (Tokenly and
 * Seedream refuse it), and failing one does not lose the others… unless all fail.
 */
export async function generateImage(t: MediaTarget, model: string, input: ImageInput, signal?: AbortSignal): Promise<ImageResult> {
  const n = Math.min(4, Math.max(1, Math.floor(input.n ?? 1)));
  if (t.image === "comfyui") {
    // One GPU: the runs go one after another; every saved picture of every run is a result.
    const urls = await comfyImages(t, model, { prompt: input.prompt, aspect: input.aspect, refs: input.refs, n }, signal);
    return { files: await Promise.all(urls.map((u) => download(u, t, !!t.client.key, signal))) };
  }
  const one = () => (t.image === "dashscope" ? imageDashscope(t, model, input, signal) : t.image === "chat" ? imageChat(t, model, input, signal) : imageOpenai(t, model, input, signal));
  const results = await Promise.allSettled(Array.from({ length: n }, one));
  const ok = results.filter((r): r is PromiseFulfilledResult<ImageResult> => r.status === "fulfilled").map((r) => r.value);
  if (!ok.length) throw (results[0] as PromiseRejectedResult).reason;
  const sum = (k: "costUsd" | "providerCost") => (ok.some((r) => r[k] !== undefined) ? ok.reduce((s, r) => s + (r[k] ?? 0), 0) : undefined);
  const failed = results.length - ok.length;
  const out: ImageResult = { files: ok.flatMap((r) => r.files), costUsd: sum("costUsd"), providerCost: sum("providerCost") };
  if (failed) Object.assign(out, { failed, firstError: String(((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason as Error)?.message ?? "") });
  return out;
}

async function imageOpenai(t: MediaTarget, model: string, input: ImageInput, signal?: AbortSignal): Promise<ImageResult> {
  const [w, h] = imageSize(t, input.aspect);
  const fam = family(t);
  const refs = input.refs ?? [];
  type R = { data?: { b64_json?: string; url?: string }[]; cost_usd?: number; usage?: { cost?: number } };
  let j: R;
  if (fam === "tokenly") {
    const body = { model, prompt: input.prompt, size: `${w}x${h}`, quality: input.quality ?? "medium", ...(refs.length ? { images: refs.map(dataUrl) } : {}) };
    j = await call<R>(t, `${base(t)}/images/${refs.length ? "edits" : "generations"}`, { body, signal });
  } else if (refs.length && fam === "openai") {
    // OpenAI's edits take the pictures as multipart files.
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", input.prompt);
    form.append("size", `${w}x${h}`);
    refs.forEach((r, i) => form.append("image[]", new Blob([new Uint8Array(r.data)], { type: r.mime }), `ref${i}.${r.mime.split("/")[1] ?? "png"}`));
    j = await call<R>(t, `${base(t)}/images/edits`, { form, signal });
  } else {
    const body: Record<string, unknown> = { model, prompt: input.prompt, size: `${w}x${h}` };
    if (fam === "ark") Object.assign(body, { response_format: "url", watermark: false, ...(refs.length ? { image: refs.length === 1 ? dataUrl(refs[0]) : refs.map(dataUrl) } : {}) });
    j = await call<R>(t, `${base(t)}/images/generations`, { body, signal });
  }
  const files: MediaFile[] = await Promise.all(
    (j.data ?? []).filter((d) => d.b64_json || d.url).map((d): MediaFile | Promise<MediaFile> => (d.b64_json ? { mime: "image/png", data: Buffer.from(d.b64_json, "base64") } : download(d.url!, t, false, signal))),
  );
  if (!files.length) throw new Error(`${who(t) ?? "Tokenly"}：返回里没有图片`);
  return { files: files.map(sniff), ...(typeof j.cost_usd === "number" ? { costUsd: j.cost_usd } : {}), ...(typeof j.usage?.cost === "number" ? { providerCost: j.usage.cost } : {}) };
}

async function imageDashscope(t: MediaTarget, model: string, input: ImageInput, signal?: AbortSignal): Promise<ImageResult> {
  const [w, h] = imageSize(t, input.aspect);
  const content = [...(input.refs ?? []).map((r) => ({ image: dataUrl(r) })), { text: input.prompt }];
  type R = { output?: { choices?: { message?: { content?: { image?: string }[] } }[] } };
  const j = await call<R>(t, `${origin(t)}/api/v1/services/aigc/multimodal-generation/generation`, { body: { model, input: { messages: [{ role: "user", content }] }, parameters: { size: `${w}*${h}` } }, signal });
  const urls = (j.output?.choices ?? []).flatMap((c) => (c.message?.content ?? []).map((x) => x.image).filter((u): u is string => !!u));
  if (!urls.length) throw new Error(`${who(t)}：返回里没有图片`);
  return { files: (await Promise.all(urls.map((u) => download(u, t, false, signal)))).map(sniff) };
}

async function imageChat(t: MediaTarget, model: string, input: ImageInput, signal?: AbortSignal): Promise<ImageResult> {
  const content = [{ type: "text", text: input.prompt }, ...(input.refs ?? []).map((r) => ({ type: "image_url", image_url: { url: dataUrl(r) } }))];
  type Img = { image_url?: { url?: string } | string; url?: string; type?: string };
  type R = { choices?: { message?: { images?: Img[]; content?: string | Img[] } }[]; usage?: { cost?: number } };
  const j = await call<R>(t, `${base(t)}/chat/completions`, { body: { model, messages: [{ role: "user", content }], modalities: ["image", "text"], image_config: { aspect_ratio: input.aspect } }, signal });
  const msg = j.choices?.[0]?.message;
  const parts: Img[] = [...(msg?.images ?? []), ...(Array.isArray(msg?.content) ? msg.content.filter((c) => c.type === "image_url") : [])];
  const urls = parts.map((p) => (typeof p.image_url === "string" ? p.image_url : (p.image_url?.url ?? p.url))).filter((u): u is string => !!u);
  if (!urls.length) throw new Error(`${who(t)}：模型没有返回图片${typeof msg?.content === "string" && msg.content ? `（它说：${msg.content.slice(0, 200)}）` : ""}`);
  return { files: (await Promise.all(urls.map((u) => download(u, t, false, signal)))).map(sniff), ...(typeof j.usage?.cost === "number" ? { providerCost: j.usage.cost } : {}) };
}

/** The real type from the bytes (base64 answers do not say whether it is PNG, JPEG or WebP). */
function sniff(f: MediaFile): MediaFile {
  const b = f.data;
  if (b[0] === 0x89 && b[1] === 0x50) return { ...f, mime: "image/png" };
  if (b[0] === 0xff && b[1] === 0xd8) return { ...f, mime: "image/jpeg" };
  if (b.subarray(0, 4).toString() === "RIFF" && b.subarray(8, 12).toString() === "WEBP") return { ...f, mime: "image/webp" };
  return f;
}
export const extOf = (mime: string) => ({ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" })[mime] ?? (mime.startsWith("video/") ? "mp4" : "png");

// ── Videos ───────────────────────────────────────────────────────────
/** Starts a video; returns the provider's task id (and Tokenly's charge, taken in full up front). */
export async function submitVideo(t: MediaTarget, model: string, input: VideoInput, signal?: AbortSignal): Promise<{ remoteId: string; costUsd?: number }> {
  if (t.video === "comfyui") return { remoteId: await comfySubmit(t, model, { prompt: input.prompt, aspect: input.aspect, image: input.image }, signal) };
  const res = input.resolution ?? "720P";
  const sec = input.seconds;
  if (t.video === "dashscope") {
    // HappyHorse and HappyWan (2026-12-07) take the first frame as input.media; the older wan models as img_url.
    const image = !input.image ? {} : /^happy/i.test(model) ? { media: [{ type: "first_frame", url: dataUrl(input.image) }] } : { img_url: dataUrl(input.image) };
    const j = await call<{ output?: { task_id?: string } }>(t, `${origin(t)}/api/v1/services/aigc/video-generation/video-synthesis`, {
      headers: { "X-DashScope-Async": "enable" },
      body: { model, input: { prompt: input.prompt, ...image }, parameters: { resolution: res.toUpperCase(), ...(input.image ? {} : { ratio: input.aspect }), ...(sec ? { duration: sec } : {}), ...(input.audio !== undefined ? { audio: input.audio } : {}) } },
      signal,
      timeout: 120_000,
    });
    return { remoteId: need(j.output?.task_id, t) };
  }
  if (t.video === "ark") {
    const content: unknown[] = [{ type: "text", text: input.prompt }];
    if (input.image) content.push({ type: "image_url", image_url: { url: dataUrl(input.image) }, role: "first_frame" });
    // With a first frame the clip follows the picture's shape (Seedance refuses an explicit ratio then).
    const body = { model, content, ...(input.image ? {} : { ratio: input.aspect }), resolution: res.toLowerCase(), ...(sec ? { duration: sec } : {}), ...(input.audio !== undefined ? { generate_audio: input.audio } : {}), watermark: false };
    const j = await call<{ id?: string }>(t, `${base(t)}/contents/generations/tasks`, { body, signal, timeout: 120_000 });
    return { remoteId: need(j.id, t) };
  }
  if (t.video === "zhipu") {
    const [w, h] = videoSize(res, input.aspect);
    const body = { model, prompt: input.prompt, ...(input.image ? { image_url: dataUrl(input.image) } : { size: `${w}x${h}` }), ...(sec ? { duration: sec } : {}), ...(input.audio !== undefined ? { with_audio: input.audio } : {}) };
    const j = await call<{ id?: string }>(t, `${base(t)}/videos/generations`, { body, signal, timeout: 120_000 });
    return { remoteId: need(j.id, t) };
  }
  // OpenAI shape. Tokenly takes its own fields (resolution / aspect_ratio / data-URL first frame, FTokenly docs/19).
  if (t.tokenly) {
    const body = { model, prompt: input.prompt, ...(sec ? { seconds: sec } : {}), resolution: res, ...(input.image ? {} : { aspect_ratio: input.aspect }), ...(input.audio !== undefined ? { generate_audio: input.audio } : {}), ...(input.image ? { image_url: dataUrl(input.image) } : {}) };
    const j = await call<{ id?: string; cost_usd?: number }>(t, `${base(t)}/videos`, { body, signal, timeout: 120_000 });
    return { remoteId: need(j.id, t), ...(typeof j.cost_usd === "number" ? { costUsd: j.cost_usd } : {}) };
  }
  const [w, h] = videoSize(res, input.aspect);
  if (input.image) {
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", input.prompt);
    form.append("size", `${w}x${h}`);
    if (sec) form.append("seconds", String(sec));
    form.append("input_reference", new Blob([new Uint8Array(input.image.data)], { type: input.image.mime }), `first.${extOf(input.image.mime)}`);
    const j = await call<{ id?: string }>(t, `${base(t)}/videos`, { form, signal, timeout: 120_000 });
    return { remoteId: need(j.id, t) };
  }
  const j = await call<{ id?: string }>(t, `${base(t)}/videos`, { body: { model, prompt: input.prompt, size: `${w}x${h}`, ...(sec ? { seconds: String(sec) } : {}) }, signal, timeout: 120_000 });
  return { remoteId: need(j.id, t) };
}
function need(id: string | undefined, t: MediaTarget) {
  if (!id) throw new Error(`${who(t) ?? "Tokenly"}：提交成功但没有返回任务 ID`);
  return id;
}

/** One look at a video task. */
export async function videoStatus(t: MediaTarget, remoteId: string, signal?: AbortSignal): Promise<VideoStatus> {
  const id = encodeURIComponent(remoteId);
  if (t.video === "comfyui") {
    const s = await comfyStatus(t, remoteId, signal);
    if (s.state !== "done") return s;
    return { state: "done", url: s.urls.find((u) => /\.(mp4|webm|mov|gif|webp)(&|$)/i.test(new URL(u).searchParams.get("filename") ?? "")) ?? s.urls[0] };
  }
  if (t.video === "dashscope") {
    const j = await call<{ output?: { task_status?: string; video_url?: string; message?: string; code?: string } }>(t, `${origin(t)}/api/v1/tasks/${id}`, { signal, timeout: 60_000 });
    const s = j.output?.task_status ?? "";
    if (s === "SUCCEEDED") return j.output?.video_url ? { state: "done", url: j.output.video_url } : { state: "failed", error: "任务成功但没有返回视频地址" };
    if (/FAILED|CANCELED|UNKNOWN/.test(s)) return { state: "failed", error: `${j.output?.code ?? s} ${j.output?.message ?? ""}`.trim() };
    return { state: "running" };
  }
  if (t.video === "ark") {
    const j = await call<{ status?: string; content?: { video_url?: string }; error?: { code?: string; message?: string } }>(t, `${base(t)}/contents/generations/tasks/${id}`, { signal, timeout: 60_000 });
    if (j.status === "succeeded") return j.content?.video_url ? { state: "done", url: j.content.video_url } : { state: "failed", error: "任务成功但没有返回视频地址" };
    if (j.status === "failed" || j.status === "cancelled" || j.status === "expired") return { state: "failed", error: `${j.error?.code ?? j.status} ${j.error?.message ?? ""}`.trim() };
    return { state: "running" };
  }
  if (t.video === "zhipu") {
    const j = await call<{ task_status?: string; video_result?: { url?: string }[]; error?: { message?: string } }>(t, `${base(t)}/async-result/${id}`, { signal, timeout: 60_000 });
    if (j.task_status === "SUCCESS") return j.video_result?.[0]?.url ? { state: "done", url: j.video_result[0].url } : { state: "failed", error: "任务成功但没有返回视频地址" };
    if (j.task_status === "FAIL") return { state: "failed", error: j.error?.message ?? "生成失败" };
    return { state: "running" };
  }
  const j = await call<{ status?: string; error?: { message?: string } | null; cost_usd?: number; content_url?: string | null }>(t, `${base(t)}/videos/${id}`, { signal, timeout: 60_000 });
  const cost = typeof j.cost_usd === "number" ? { costUsd: j.cost_usd } : {};
  // The file needs the key: the content route (Tokenly's content_url is the same place).
  if (j.status === "completed") return { state: "done", url: j.content_url ?? `${base(t)}/videos/${id}/content`, ...cost };
  if (j.status === "failed" || j.status === "cancelled") return { state: "failed", error: j.error?.message ?? "生成失败", ...cost };
  return { state: "running", ...cost };
}

/** Downloads a finished video. OpenAI-shaped results need the key; the others are signed links. */
export const fetchVideo = (t: MediaTarget, url: string, signal?: AbortSignal) => download(url, t, t.video === "openai" || (t.video === "comfyui" && !!t.client.key), signal);

/** A ComfyUI server: its usual port, or "comfy" in the address (Comfy Cloud, self-hosted). */
export function isComfyUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    return u.port === "8188" || /comfy/i.test(u.hostname);
  } catch {
    return false;
  }
}
