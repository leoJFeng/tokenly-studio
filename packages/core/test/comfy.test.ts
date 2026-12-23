// ComfyUI workflows in 「创作」 (docs/15 §B): reading an exported workflow, filling it, running it on a fake ComfyUI.
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { analyzeWorkflow, comfyImages, fillWorkflow } from "../src/comfy.ts";
import { defaultMediaApis, generateImage, submitVideo, videoStatus, fetchVideo, type MediaTarget } from "../src/media.ts";

/** ComfyUI's default text-to-image workflow, as 「导出（API）」 writes it. */
const DEFAULT = {
  "3": { class_type: "KSampler", inputs: { seed: 156680208700286, steps: 20, cfg: 8, sampler_name: "euler", scheduler: "normal", denoise: 1, model: ["4", 0], positive: ["6", 0], negative: ["7", 0], latent_image: ["5", 0] } },
  "4": { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: "v1-5-pruned-emaonly.safetensors" } },
  "5": { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
  "6": { class_type: "CLIPTextEncode", inputs: { text: "beautiful scenery nature glass bottle", clip: ["4", 1] }, _meta: { title: "CLIP Text Encode (Prompt)" } },
  "7": { class_type: "CLIPTextEncode", inputs: { text: "text, watermark", clip: ["4", 1] } },
  "8": { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
  "9": { class_type: "SaveImage", inputs: { filename_prefix: "ComfyUI", images: ["8", 0] } },
};

test("reads the default workflow: positive prompt, seed, size, picture output", () => {
  const a = analyzeWorkflow(DEFAULT);
  assert.deepEqual(a.workflow.prompt, ["6", "text"]);
  assert.deepEqual(a.workflow.seeds, [["3", "seed"]]);
  assert.deepEqual(a.workflow.size, ["5", "width", "height"]);
  assert.equal(a.workflow.image, undefined);
  assert.equal(a.workflow.kind, "image");
  assert.equal(a.prompts.length, 2);
  assert.match(a.prompts.find((p) => p.slot[0] === "7")!.label, /反向提示词/);
  assert.ok(a.notes.some((n) => n.includes("没有 LoadImage")));
});

test("refuses the UI format with the way to export the right one; finds video outputs and LoadImage", () => {
  assert.throws(() => analyzeWorkflow({ nodes: [], links: [] }), /导出（API）/);
  assert.throws(() => analyzeWorkflow({ "1": { foo: 1 } }), /API 格式/);
  const v = analyzeWorkflow({
    "1": { class_type: "LoadImage", inputs: { image: "a.png" } },
    "2": { class_type: "TokenlyVideo", inputs: { prompt: "海浪", first_frame: ["1", 0], seed: 0 } },
  });
  assert.equal(v.workflow.kind, "video");
  assert.deepEqual(v.workflow.image, ["1", "image"]);
  assert.deepEqual(v.workflow.prompt, ["2", "prompt"]);
});

test("filling: prompt, new seeds, aspect at the same pixel count (multiples of 64), the original left alone", () => {
  const w = analyzeWorkflow(DEFAULT).workflow;
  const g = fillWorkflow(w, { prompt: "橘猫", aspect: "16:9" }, () => 0.5);
  assert.equal(g["6"].inputs.text, "橘猫");
  assert.equal(g["7"].inputs.text, "text, watermark");
  assert.equal(g["3"].inputs.seed, 2 ** 30);
  // Real ComfyUI rejected 2^48-range seeds on a node capped at 2^31-1 (docs/15): stay below 2^31.
  assert.ok(fillWorkflow(w, { prompt: "x" }, () => 0.999999)["3"].inputs.seed < 2 ** 31);
  assert.deepEqual([g["5"].inputs.width, g["5"].inputs.height], [704, 384]);
  assert.equal(w.graph["6"].inputs.text, "beautiful scenery nature glass bottle");
});

/** A fake ComfyUI: /prompt, /history (running once, then done), /view, /upload/image, /system_stats. */
async function fakeComfy(opts: { fail?: "validate" | "run"; video?: boolean } = {}) {
  const seen: { path: string; body: string }[] = [];
  let looks = 0;
  const srv = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ path: req.url ?? "", body });
    const json = (o: unknown, s = 200) => (res.writeHead(s, { "content-type": "application/json" }), res.end(JSON.stringify(o)));
    if (req.url === "/prompt") {
      if (opts.fail === "validate") return json({ error: { type: "prompt_outputs_failed_validation", message: "Prompt outputs failed validation", details: "" }, node_errors: { "4": { class_type: "CheckpointLoaderSimple", errors: [{ message: "Value not in list", details: "ckpt_name: 'v1-5.safetensors' not in []" }] } } }, 400);
      return json({ prompt_id: "p1", number: 1, node_errors: {} });
    }
    if (req.url === "/history/p1") {
      if (++looks < 2) return json({});
      if (opts.fail === "run") return json({ p1: { status: { status_str: "error", completed: false, messages: [["execution_error", { node_id: "3", node_type: "KSampler", exception_message: "CUDA out of memory" }]] }, outputs: {} } });
      const out = opts.video ? { "2": { images: [{ filename: "tokenly_video_00001_.mp4", subfolder: "", type: "output" }], animated: [true] } } : { "9": { images: [{ filename: "ComfyUI_00001_.png", subfolder: "", type: "output" }, { filename: "prev.png", subfolder: "", type: "temp" }] } };
      return json({ p1: { status: { status_str: "success", completed: true, messages: [] }, outputs: out } });
    }
    if (req.url?.startsWith("/view?")) {
      const mp4 = req.url.includes(".mp4");
      res.writeHead(200, { "content-type": mp4 ? "video/mp4" : "image/png" });
      return res.end(mp4 ? Buffer.from("\0\0\0\x18ftypisom") : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    }
    if (req.url === "/upload/image") return json({ name: "tokenly-1.png", subfolder: "", type: "input" });
    if (req.url === "/queue") return json(req.method === "GET" ? { queue_running: [[1, "p1", {}]], queue_pending: [] } : {});
    if (req.url === "/interrupt") return json({});
    json({ error: "not found" }, 404);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { srv, seen, base: `http://127.0.0.1:${(srv.address() as AddressInfo).port}` };
}

const target = (base: string, workflows: MediaTarget["workflows"]): MediaTarget => ({ client: { baseUrl: base, key: "", provider: "我的 ComfyUI" }, image: "comfyui", video: "comfyui", workflows });

test("runs a picture workflow: fills it, waits, fetches only output files", async () => {
  const { srv, seen, base } = await fakeComfy();
  const t = target(base, { 默认: analyzeWorkflow(DEFAULT).workflow });
  const r = await generateImage(t, "默认", { prompt: "橘猫", aspect: "1:1" });
  assert.equal(r.files.length, 1);
  assert.equal(r.files[0].mime, "image/png");
  const sent = JSON.parse(seen.find((s) => s.path === "/prompt")!.body);
  assert.equal(sent.prompt["6"].inputs.text, "橘猫");
  assert.equal(sent.client_id, "tokenly-studio");
  srv.close();
});

test("ComfyUI's own errors are shown, naming the node", async () => {
  const bad = await fakeComfy({ fail: "validate" });
  await assert.rejects(generateImage(target(bad.base, { w: analyzeWorkflow(DEFAULT).workflow }), "w", { prompt: "x", aspect: "1:1" }), /我的 ComfyUI：400 .*节点 4（CheckpointLoaderSimple）Value not in list/);
  bad.srv.close();
  const run = await fakeComfy({ fail: "run" });
  await assert.rejects(generateImage(target(run.base, { w: analyzeWorkflow(DEFAULT).workflow }), "w", { prompt: "x", aspect: "1:1" }), /节点 3（KSampler）出错：CUDA out of memory/);
  run.srv.close();
  await assert.rejects(generateImage(target("http://127.0.0.1:9", { w: analyzeWorkflow(DEFAULT).workflow }), "w", { prompt: "x", aspect: "1:1" }), /ComfyUI 开着吗/);
});

test("video workflow: the input picture is uploaded, the run is polled like other videos", async () => {
  const { srv, seen, base } = await fakeComfy({ video: true });
  const w = analyzeWorkflow({ "1": { class_type: "LoadImage", inputs: { image: "a.png" } }, "2": { class_type: "TokenlyVideo", inputs: { prompt: "", first_frame: ["1", 0], seed: 0 } } }).workflow;
  const t = target(base, { 视频: w });
  const s = await submitVideo(t, "视频", { prompt: "海浪", aspect: "16:9", image: { data: Buffer.from([137, 80, 78, 71]), mime: "image/png" } });
  assert.equal(s.remoteId, "p1");
  const sent = JSON.parse(seen.find((x) => x.path === "/prompt")!.body);
  assert.equal(sent.prompt["1"].inputs.image, "tokenly-1.png");
  assert.equal(sent.prompt["2"].inputs.prompt, "海浪");
  assert.deepEqual(await videoStatus(t, "p1"), { state: "running" });
  const done = await videoStatus(t, "p1");
  assert.equal(done.state, "done");
  const f = await fetchVideo(t, (done as { url: string }).url);
  assert.equal(f.mime, "video/mp4");
  srv.close();
});

test("an address on port 8188 is taken for ComfyUI", () => {
  assert.deepEqual(defaultMediaApis("http://127.0.0.1:8188"), { image: "comfyui", video: "comfyui" });
  assert.deepEqual(defaultMediaApis("https://api.openai.com/v1"), { image: "openai", video: "openai" });
});

test("cancel: the run is taken off the queue and interrupted, so the GPU is freed", async () => {
  const { srv, seen, base } = await fakeComfy();
  const t = target(base, { 默认: analyzeWorkflow(DEFAULT).workflow });
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 30);
  try {
    await assert.rejects(comfyImages(t, "默认", { prompt: "橘猫" }, ac.signal, 50), /已取消/);
  } finally {
    srv.close();
  }
  const del = seen.find((x) => x.path === "/queue" && x.body);
  assert.deepEqual(JSON.parse(del!.body), { delete: ["p1"] });
  assert.deepEqual(JSON.parse(seen.find((x) => x.path === "/interrupt")!.body), { prompt_id: "p1" });
});
