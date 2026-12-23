// 「创作」(docs/13): every picture / video API shape against a stub, the provider fields, the history,
// and the coding agent's generate_image (asks after FREE_IMAGES in 「询问」, never in 「自动」 / 「全权」, docs/20). No spend.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fakeServer } from "./fake-server.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tks-media-"));
process.env.TOKENLY_HOME = home;
const core = await import("../src/index.ts");
const { mediaKind, defaultMediaApis, generateImage, submitVideo, videoStatus, fetchVideo, imageSize, videoSize, providerModels, providerMedia, providerTarget, saveProvider, loadProviders, modelKind } = core;
const { saveCreation, listCreations, storeFiles, deleteCreation, newCreationId, Agent, BUILTIN_MODELS, FREE_IMAGES } = core;
type MediaTarget = import("../src/media.ts").MediaTarget;
type Provider = import("../src/providers.ts").Provider;

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPG = Buffer.from("ffd8ffe000104a464946", "hex");
const MP4 = Buffer.from("000000186674797069736f6d", "hex");

/** A fetch that answers by URL and records what was sent. */
function stub(routes: Record<string, (body: Record<string, unknown> | null, init: RequestInit) => { status?: number; json?: unknown; bytes?: Buffer; type?: string }>) {
  const calls: { url: string; method: string; body: Record<string, unknown> | null; headers: Record<string, string>; form?: FormData }[] = [];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url: u, method: init.method ?? "GET", body, headers: (init.headers ?? {}) as Record<string, string>, ...(init.body instanceof FormData ? { form: init.body } : {}) });
    const key = Object.keys(routes).find((k) => u.includes(k));
    if (!key) return new Response("not found " + u, { status: 404 });
    const r = routes[key](body, init);
    if (r.bytes) return new Response(new Uint8Array(r.bytes), { status: r.status ?? 200, headers: { "content-type": r.type ?? "application/octet-stream" } });
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, calls };
}
const target = (baseUrl: string, f: typeof fetch, o: Partial<MediaTarget> = {}): MediaTarget => ({ client: { baseUrl, key: "sk-x", provider: "我的平台", fetch: f }, image: "openai", video: "openai", ...o });

test("model kinds from names; shapes from the address", () => {
  for (const m of ["gpt-image-2.5-sunburst", "wan2.7-image-pro", "qwen-image-3.0-pro", "doubao-seedream-5-0-flash-260915", "cogview-4", "google/gemini-3.1-flash-image", "flux-2-pro"]) assert.equal(mediaKind(m), "image", m);
  for (const m of ["happyhorse-1.1-t2v", "happywan", "happywan-prime", "wan3.0-video", "doubao-seedance-2-5-260628", "cogvideox-3", "kling-v3-pro", "wan2.6-i2v", "MiniMax-Hailuo-02"]) assert.equal(mediaKind(m), "video", m);
  for (const m of ["qwen3.8-max", "deepseek-v4", "glm-5", "doubao-seed-2-1-lite-260915", "text-embedding-3"]) assert.equal(mediaKind(m), null, m);
  assert.deepEqual(defaultMediaApis("https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1"), { image: "dashscope", video: "dashscope" });
  assert.deepEqual(defaultMediaApis("https://dashscope.aliyuncs.com/compatible-mode/v1"), { image: "dashscope", video: "dashscope" });
  assert.deepEqual(defaultMediaApis("https://ark.cn-beijing.volces.com/api/v3"), { image: "openai", video: "ark" });
  assert.deepEqual(defaultMediaApis("https://open.bigmodel.cn/api/paas/v4"), { image: "openai", video: "zhipu" });
  assert.deepEqual(defaultMediaApis("https://openrouter.ai/api/v1"), { image: "chat", video: "openai" });
  assert.deepEqual(defaultMediaApis("https://api.example.com/v1"), { image: "openai", video: "openai" });
});

test("sizes: Seedream ≥ 3.69 MP, Tokenly multiples of 16, video WxH from resolution + aspect", () => {
  const f = stub({}).f;
  for (const a of ["1:1", "16:9", "9:16", "4:3", "3:4"] as const) {
    const [w, h] = imageSize(target("https://ark.cn-beijing.volces.com/api/v3", f), a);
    assert.ok(w * h >= 3_686_400, a);
    const [tw, th] = imageSize(target("https://viptokenly.com/v1", f, { tokenly: true }), a);
    assert.equal(tw % 16 + (th % 16), 0);
  }
  assert.deepEqual(videoSize("720P", "16:9"), [1280, 720]);
  assert.deepEqual(videoSize("1080p", "9:16"), [1080, 1920]);
});

test("pictures, OpenAI shape: one request a picture (no n), base64 or links, Tokenly's quality and cost", async () => {
  const { f, calls } = stub({
    "/images/generations": () => ({ json: { data: [{ b64_json: JPG.toString("base64") }], cost_usd: 0.05 } }),
  });
  const r = await generateImage(target("https://viptokenly.com/v1", f, { tokenly: true }), "gpt-image-2.5-sunburst", { prompt: "猫", aspect: "16:9", n: 2, quality: "high" });
  assert.equal(r.files.length, 2);
  assert.equal(r.files[0].mime, "image/jpeg"); // from the bytes, not assumed PNG
  assert.equal(r.costUsd, 0.1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { model: "gpt-image-2.5-sunburst", prompt: "猫", size: "1536x864", quality: "high" });
  assert.equal(calls[0].headers.Authorization, "Bearer sk-x");

  // Seedream on 火山方舟: link answer, no watermark, reference picture as a data URL.
  const ark = stub({
    "/images/generations": () => ({ json: { data: [{ url: "https://tos.example/x.png?X-Tos-Expires=86400" }] } }),
    "tos.example": () => ({ bytes: PNG, type: "image/png" }),
  });
  const a = await generateImage(target("https://ark.cn-beijing.volces.com/api/v3", ark.f), "doubao-seedream-5-0", { prompt: "狗", aspect: "1:1", refs: [{ data: PNG, mime: "image/png" }] });
  assert.equal(a.files[0].mime, "image/png");
  assert.equal(a.costUsd, undefined);
  const body = ark.calls[0].body!;
  assert.equal(body.size, "2048x2048");
  assert.equal(body.watermark, false);
  assert.match(String(body.image), /^data:image\/png;base64,/);
  assert.ok(!("n" in body));

  // Plain OpenAI with a reference: multipart /images/edits.
  const oa = stub({ "/images/edits": () => ({ json: { data: [{ b64_json: PNG.toString("base64") }] } }) });
  await generateImage(target("https://api.openai.com/v1", oa.f), "gpt-image-2", { prompt: "x", aspect: "3:4", refs: [{ data: PNG, mime: "image/png" }] });
  assert.ok(oa.calls[0].form);
  assert.equal(oa.calls[0].form!.get("size"), "1024x1536");
  assert.ok(oa.calls[0].form!.get("image[]") instanceof Blob);
});

test("pictures: some of a batch fail → the rest are kept and the failure reported; all fail → the provider's error", async () => {
  let n = 0;
  const { f } = stub({ "/images/generations": () => (n++ === 0 ? { status: 500, json: { error: { message: "boom" } } } : { json: { data: [{ b64_json: PNG.toString("base64") }] } }) });
  const r = await generateImage(target("https://api.example.com/v1", f), "m", { prompt: "x", aspect: "1:1", n: 3 });
  assert.equal(r.files.length, 2);
  assert.equal(r.failed, 1);
  assert.match(r.firstError!, /我的平台：500 boom/);
  const bad = stub({ "/images/generations": () => ({ status: 401, json: { error: { message: "invalid key" } } }) });
  await assert.rejects(generateImage(target("https://api.example.com/v1", bad.f), "m", { prompt: "x", aspect: "1:1" }), /我的平台 的 key 无效或没有权限/);
});

test("pictures, DashScope native (千问 Token Plan): messages content, w*h size, links downloaded", async () => {
  const { f, calls } = stub({
    "/api/v1/services/aigc/multimodal-generation/generation": () => ({ json: { output: { choices: [{ message: { content: [{ image: "https://oss.example/a.png" }] } }] }, usage: { image_count: 1 } } }),
    "oss.example": () => ({ bytes: PNG, type: "image/png" }),
  });
  const t = target("https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", f, { image: "dashscope" });
  const r = await generateImage(t, "qwen-image-3.0-pro", { prompt: "山水", aspect: "16:9", refs: [{ data: JPG, mime: "image/jpeg" }] });
  assert.equal(r.files.length, 1);
  assert.equal(calls[0].url, "https://token-plan.maas.qianwenaiapi.com/api/v1/services/aigc/multimodal-generation/generation");
  assert.deepEqual(calls[0].body!.parameters, { size: "1664*928" });
  const content = (calls[0].body!.input as { messages: { content: Record<string, string>[] }[] }).messages[0].content;
  assert.match(content[0].image, /^data:image\/jpeg;base64,/);
  assert.equal(content[1].text, "山水");
  // Errors inside a 200 answer are errors too.
  const e = stub({ "/multimodal-generation/generation": () => ({ json: { code: "DataInspectionFailed", message: "内容不合规" } }) });
  await assert.rejects(generateImage({ ...t, client: { ...t.client, fetch: e.f } }, "qwen-image-3.0-pro", { prompt: "x", aspect: "1:1" }), /DataInspectionFailed 内容不合规/);
});

test("pictures, chat shape (OpenRouter): modalities, aspect, data-URL images, the provider's cost", async () => {
  const { f, calls } = stub({
    "/chat/completions": () => ({ json: { choices: [{ message: { content: "好的", images: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG.toString("base64")}` } }] } }], usage: { cost: 0.039 } } }),
  });
  const r = await generateImage(target("https://openrouter.ai/api/v1", f, { image: "chat" }), "google/gemini-3.1-flash-image", { prompt: "x", aspect: "9:16" });
  assert.equal(r.files[0].mime, "image/png");
  assert.equal(r.providerCost, 0.039);
  assert.deepEqual(calls[0].body!.modalities, ["image", "text"]);
  assert.deepEqual(calls[0].body!.image_config, { aspect_ratio: "9:16" });
  const none = stub({ "/chat/completions": () => ({ json: { choices: [{ message: { content: "我不能画图" } }] } }) });
  await assert.rejects(generateImage(target("https://openrouter.ai/api/v1", none.f, { image: "chat" }), "m", { prompt: "x", aspect: "1:1" }), /模型没有返回图片（它说：我不能画图）/);
});

test("videos: Tokenly (OpenAI shape, own fields, charge up front, file with the key)", async () => {
  let looks = 0;
  const { f, calls } = stub({
    "/videos/v_1/content": () => ({ bytes: MP4, type: "video/mp4" }),
    "/videos/v_1": () => (++looks < 2 ? { json: { id: "v_1", status: "in_progress", cost_usd: 0.48 } } : { json: { id: "v_1", status: "completed", cost_usd: 0.48, content_url: "https://viptokenly.com/v1/videos/v_1/content" } }),
    "/videos": () => ({ json: { id: "v_1", status: "queued", cost_usd: 0.48 } }),
  });
  const t = target("https://viptokenly.com/v1", f, { tokenly: true });
  const s = await submitVideo(t, "minimax-h3-max-turbo", { prompt: "海浪", aspect: "16:9", resolution: "768P", seconds: 6, audio: true });
  assert.deepEqual(s, { remoteId: "v_1", costUsd: 0.48 });
  assert.deepEqual(calls[0].body, { model: "minimax-h3-max-turbo", prompt: "海浪", seconds: 6, resolution: "768P", aspect_ratio: "16:9", generate_audio: true });
  assert.equal((await videoStatus(t, "v_1")).state, "running");
  const done = await videoStatus(t, "v_1");
  assert.equal(done.state, "done");
  const file = await fetchVideo(t, done.url!);
  assert.equal(file.mime, "video/mp4");
  assert.equal(calls.at(-1)!.headers.Authorization, "Bearer sk-x");
  // A first frame replaces the aspect.
  await submitVideo(t, "ltx-2.5-fast", { prompt: "x", aspect: "16:9", image: { data: PNG, mime: "image/png" } });
  assert.ok(!("aspect_ratio" in calls.at(-1)!.body!));
  assert.match(String(calls.at(-1)!.body!.image_url), /^data:image\/png/);
});

test("videos: DashScope async (header, /tasks), 火山方舟 Seedance (content, first frame, no ratio), 智谱 (async-result)", async () => {
  const ds = stub({
    "/video-generation/video-synthesis": () => ({ json: { output: { task_id: "t1", task_status: "PENDING" } } }),
    "/api/v1/tasks/t1": () => ({ json: { output: { task_status: "SUCCEEDED", video_url: "https://oss.example/v.mp4" } } }),
    "oss.example": () => ({ bytes: MP4, type: "video/mp4" }),
  });
  const td = target("https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", ds.f, { video: "dashscope" });
  assert.equal((await submitVideo(td, "happyhorse-1.1-t2v", { prompt: "x", aspect: "9:16", resolution: "720P", seconds: 5 })).remoteId, "t1");
  assert.equal(ds.calls[0].headers["X-DashScope-Async"], "enable");
  assert.deepEqual(ds.calls[0].body!.parameters, { resolution: "720P", ratio: "9:16", duration: 5 });
  const st = await videoStatus(td, "t1");
  assert.deepEqual(st, { state: "done", url: "https://oss.example/v.mp4" });
  assert.equal((await fetchVideo(td, st.url!)).mime, "video/mp4");
  assert.equal(ds.calls.at(-1)!.headers.Authorization, undefined, "signed links get no key");
  // HappyWan / HappyHorse image-to-video: the first frame in input.media; older wan models: img_url.
  const n = ds.calls.length;
  await submitVideo(td, "happywan-prime", { prompt: "x", aspect: "16:9", image: { data: JPG, mime: "image/jpeg" } });
  const hw = ds.calls[n].body!.input as { media?: { type: string; url: string }[]; img_url?: string };
  assert.equal(hw.media?.[0].type, "first_frame");
  assert.match(hw.media![0].url, /^data:image\/jpeg;base64,/);
  assert.equal(hw.img_url, undefined);
  await submitVideo(td, "wan2.6-i2v", { prompt: "x", aspect: "16:9", image: { data: JPG, mime: "image/jpeg" } });
  assert.match(String((ds.calls[n + 1].body!.input as { img_url?: string }).img_url), /^data:image\/jpeg/);

  const ark = stub({
    "/contents/generations/tasks/cgt-1": () => ({ json: { id: "cgt-1", status: "failed", error: { code: "OutputVideoSensitiveContentDetected", message: "敏感" } } }),
    "/contents/generations/tasks": () => ({ json: { id: "cgt-1" } }),
  });
  const ta = target("https://ark.cn-beijing.volces.com/api/v3", ark.f, { video: "ark" });
  await submitVideo(ta, "doubao-seedance-2-5", { prompt: "x", aspect: "16:9", resolution: "1080P", seconds: 5, image: { data: JPG, mime: "image/jpeg" } });
  const b = ark.calls[0].body!;
  assert.equal(b.resolution, "1080p");
  assert.ok(!("ratio" in b));
  assert.equal((b.content as { role?: string }[])[1].role, "first_frame");
  assert.deepEqual(await videoStatus(ta, "cgt-1"), { state: "failed", error: "OutputVideoSensitiveContentDetected 敏感" });

  const zp = stub({
    "/videos/generations": () => ({ json: { id: "z1", task_status: "PROCESSING" } }),
    "/async-result/z1": () => ({ json: { task_status: "SUCCESS", video_result: [{ url: "https://cdn.example/z.mp4", cover_image_url: "x" }] } }),
  });
  const tz = target("https://open.bigmodel.cn/api/paas/v4", zp.f, { video: "zhipu" });
  await submitVideo(tz, "cogvideox-3", { prompt: "x", aspect: "16:9", resolution: "1080P", audio: true });
  assert.equal(zp.calls[0].body!.size, "1920x1080");
  assert.equal(zp.calls[0].body!.with_audio, true);
  assert.equal((await videoStatus(tz, "z1")).url, "https://cdn.example/z.mp4");
});

test("providers: picture / video models leave the chat list; shapes stored or guessed; kinds set by hand", () => {
  const p = saveProvider({ id: "pm1", name: "我的火山", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", wire: "chat", search: "none", preset: "ark", models: ["doubao-seed-2-1", "doubao-seedream-5-0", "doubao-seedance-2-5", "my-painter"], kinds: { "my-painter": "image", gone: "video" } } as Provider, "sk-ark", { get: () => "sk-ark", set: () => {}, delete: () => {} });
  assert.deepEqual(p.kinds, { "my-painter": "image" });
  assert.deepEqual(providerModels(p, null).map((m) => m.upstream), ["doubao-seed-2-1"]);
  assert.deepEqual(providerMedia(p, "image"), ["doubao-seedream-5-0", "my-painter"]);
  assert.deepEqual(providerMedia(p, "video"), ["doubao-seedance-2-5"]);
  assert.equal(modelKind(p, "doubao-seed-2-1"), "chat");
  const t = providerTarget(p, { get: () => "sk-ark", set: () => {}, delete: () => {} });
  assert.equal(t.image, "openai");
  assert.equal(t.video, "ark");
  assert.equal(t.client.key, "sk-ark");
  const q = saveProvider({ ...p, imageApi: "chat", videoApi: "bogus" } as unknown as Provider, undefined, { get: () => null, set: () => {}, delete: () => {} });
  assert.equal(q.imageApi, "chat");
  assert.equal(q.videoApi, undefined);
  assert.equal(loadProviders().find((x) => x.id === "pm1")!.imageApi, "chat");
});

test("history: newest first, files stored and deleted with the record", () => {
  const id = newCreationId();
  const files = storeFiles(id, [{ data: PNG, mime: "image/png" }, { data: MP4, mime: "video/mp4" }]);
  assert.ok(files[0].endsWith(".png") && files[1].endsWith(".mp4"));
  saveCreation({ id, kind: "image", createdAt: 2, prompt: "a", model: "m", modelName: "m", source: "Tokenly", aspect: "1:1", status: "done", files });
  saveCreation({ id: "old", kind: "video", createdAt: 1, prompt: "b", model: "m", modelName: "m", source: "x", aspect: "1:1", status: "running", files: [], remoteId: "t" });
  assert.deepEqual(listCreations().map((c) => c.id), [id, "old"]);
  deleteCreation(id);
  assert.ok(!fs.existsSync(files[0]));
  assert.deepEqual(listCreations().map((c) => c.id), ["old"]);
});

test("agent generate_image: saved in the workspace, undoable, Tokenly cost counted; asks after the free ones; none without a model", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tks-img-")));
  const calls = Array.from({ length: FREE_IMAGES + 1 }, (_, i) => ({ name: "generate_image", args: { prompt: `精灵 ${i}`, path: `assets/s${i}`, aspect: "1:1" } }));
  const srv = await fakeServer([{ calls }, { text: "做好了" }]);
  const asked: string[] = [];
  const made: string[] = [];
  const ends: { output: string; files?: string[] }[] = [];
  const agent = new Agent({
    client: { baseUrl: srv.baseUrl, key: "k" },
    catalog: BUILTIN_MODELS,
    model: "deepseek-v4-flash",
    root,
    mode: "ask",
    web: false,
    approve: async (r) => {
      asked.push(r.reason ?? "");
      return "no";
    },
    onEvent: (e) => e.type === "tool_end" && ends.push(e),
    image: { label: "GPT Image 2.5 Sunburst（Tokenly）", priceUsd: 0.05, generate: async (i) => (made.push(i.prompt), { files: [{ data: PNG, mime: "image/png" }], costUsd: 0.05 }) },
  });
  await agent.send("做个小游戏");
  assert.equal(made.length, FREE_IMAGES);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /已经生成了 20 张图，每张约 \$0\.05/);
  assert.ok(fs.existsSync(path.join(root, "assets", "s0.png")), "extension from the real type");
  assert.ok(ends[0].files?.[0].endsWith("s0.png"));
  assert.match(ends.at(-1)!.output, /用户拒绝/);
  assert.ok(agent.cost >= 1 && agent.cost < 1.01, String(agent.cost)); // 20 pictures + a little for the chat tokens
  const req = srv.requests[0].body as { tools: { function?: { name: string }; name?: string }[]; messages: { content: string }[] };
  assert.ok(JSON.stringify(req.tools).includes("generate_image"));
  assert.ok(JSON.stringify(req).includes("generate_image makes real artwork"));
  agent.checkpoints.undoAll();
  assert.ok(!fs.existsSync(path.join(root, "assets", "s0.png")));
  await srv.close();

  // 「自动」 and 「全权」: no count limit (docs/20), 25 pictures without a question.
  for (const mode of ["auto", "full"] as const) {
    const many = Array.from({ length: 25 }, (_, i) => ({ name: "generate_image", args: { prompt: `p${i}`, path: `m/${mode}${i}.png` } }));
    const s3 = await fakeServer([{ calls: many }, { text: "好" }]);
    let n = 0, q = 0;
    const a3 = new Agent({ client: { baseUrl: s3.baseUrl, key: "k" }, catalog: BUILTIN_MODELS, model: "deepseek-v4-flash", root, mode, web: false, approve: async () => (q++, "no"), onEvent: () => {}, image: { label: "x", priceUsd: 0.05, generate: async () => (n++, { files: [{ data: PNG, mime: "image/png" }] }) } });
    await a3.send("画");
    assert.equal(n, 25, mode);
    assert.equal(q, 0, mode);
    await s3.close();
  }

  // No picture model: no tool, and the model is told to draw with code.
  const srv2 = await fakeServer([{ text: "好" }]);
  const a2 = new Agent({ client: { baseUrl: srv2.baseUrl, key: "k" }, catalog: BUILTIN_MODELS, model: "deepseek-v4-flash", root, mode: "auto", web: false, approve: async () => "yes", onEvent: () => {} });
  await a2.send("做个小游戏");
  const body = JSON.stringify(srv2.requests[0].body);
  assert.ok(!body.includes('"generate_image"'));
  assert.ok(body.includes("you cannot generate images here"));
  await srv2.close();
});

test("P图 (docs/29): the change becomes an instruction to keep everything else", async () => {
  const { editPrompt } = await import("../src/index.ts");
  const p = editPrompt("  把背景换成海边 ");
  assert.match(p, /^修改这张图片：把背景换成海边\n/);
  assert.match(p, /保持原图的构图、主体、人物长相、文字和画风不变/);
});
