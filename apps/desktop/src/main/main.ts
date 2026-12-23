/**
 * Tokenly Studio desktop — Electron main process (docs/04). Owns everything privileged: credentials,
 * files, commands, network. The window only talks to it through the whitelisted IPC in preload.ts.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import {
  Agent,
  apiBase,
  BUILTIN_MODELS,
  CHAT_SYSTEM_PROMPT,
  checkKey,
  clearLogin,
  costUsd,
  DEFAULT_AGENT_MODEL,
  DEFAULT_SITE,
  deleteSession,
  listSessions,
  loadLogin,
  loadSession,
  modelInfo,
  newSessionId,
  platform,
  webTurn,
  webService,
  saveLogin,
  loadProviders,
  saveProvider,
  deleteProvider,
  keyHint,
  providerClient,
  providerKey,
  parseRef,
  analyzeWorkflow,
  comfyCheck,
  fetchProviderModels,
  newModels,
  probeSearch,
  loadSearchOrder,
  saveSearchOrder,
  saveSearchKey,
  searchKey,
  modelRoutes,
  ownModels,
  searchService,
  usableSearch,
  SEARCH_SERVICES,
  type SearchEntry,
  PRESETS,
  CHATGPT_PRESET,
  NON_CHAT,
  chatgptKeep,
  chatgptCatalog,
  chatgptModels,
  chatgptRevoke,
  chatgptSignIn,
  newProviderId,
  type Client,
  type Provider,
  saveSession,
  startDeviceLogin,
  waitDeviceLogin,
  type Approval,
  type ChatMessage,
  type Item,
  type Login,
  type Mode,
  isMode,
  revertPush,
  STUDIO_HOME,
  type ModelInfo,
  type SessionData,
  type TokenlyImageModel,
  type TokenlyVideoModel,
} from "@tokenly-studio/core";
import { MEDIA_SCHEME, registerCreate } from "./create.ts";
import { registerOffice } from "./office.ts";
import { registerPythonScheme } from "./py-sandbox.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SITE = process.env.TOKENLY_SITE || DEFAULT_SITE;

// ── Windows (docs/25: several at once, each its own pages, sessions, models and folders) ──────
const windows = new Set<BrowserWindow>();
/** The window whose page made the IPC call being handled (set before the handler runs). */
let caller: BrowserWindow | null = null;
/** For dialogs: the calling window, else the focused one, else any. Read it before the first await. */
const winOf = () => (caller && !caller.isDestroyed() ? caller : (BrowserWindow.getFocusedWindow() ?? [...windows][0] ?? null));
/** Sessions (coding and office) by the window that opened them: closing the window stops and saves them. */
const owners = new Map<string, number>();
const ownerOf = () => winOf()?.webContents.id ?? -1;

function createWindow(view?: "office" | "code" | "chat" | "create") {
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    title: "Tokenly Studio",
    backgroundColor: "#f6f7fb",
    // Packaged builds take the icon from the .exe; development runs use the rendered logo.
    ...(app.isPackaged ? {} : { icon: path.join(here, "..", "build", "icon-256.png") }),
    autoHideMenuBar: true,
    webPreferences: { preload: path.join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.loadFile(path.join(here, "renderer", "index.html"), view ? { query: { view } } : undefined);
  // Never navigate away inside the app; open web links in the user's browser.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  // A new window opens over the last one, a little lower and to the right.
  const last = [...windows].at(-1);
  if (last && !last.isDestroyed()) {
    const [x, y] = last.getPosition();
    win.setPosition(x + 32, y + 32);
  }
  windows.add(win);
  const wc = win.webContents.id;
  win.on("closed", () => {
    windows.delete(win);
    closeOwned(wc);
  });
  if (!app.isPackaged) devHooks(win);
  return win;
}

/**
 * Development only (never in a packaged build): STUDIO_DEV_SCRIPT = JS file run in the page after load
 * (to drive the UI in tests); STUDIO_DEV_SHOTS = folder where window.__shot(name) saves screenshots.
 */
function devHooks(w: BrowserWindow) {
  const dir = process.env.STUDIO_DEV_SHOTS;
  if (dir) {
    // A covered or background window stops painting, and capturePage then returns an old frame.
    w.webContents.setBackgroundThrottling(false);
    ipcMain.handle("dev:shot", async (_e, name: string) => {
      w.webContents.invalidate();
      await new Promise((r) => setTimeout(r, 300));
      const img = await w.webContents.capturePage();
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${String(name).replace(/[^\w-]/g, "_")}.png`), img.toPNG());
    });
  }
  w.webContents.on("console-message", (e) => console.log(`[page] ${(e as unknown as { message: string }).message}`));
  const script = process.env.STUDIO_DEV_SCRIPT;
  if (script) w.webContents.once("did-finish-load", () => setTimeout(() => w.webContents.executeJavaScript(fs.readFileSync(script, "utf8")).catch((e) => console.error("[dev script]", e)), 800));
}

// The office mode's Python sandbox serves its files over its own scheme (registered before "ready").
registerPythonScheme([MEDIA_SCHEME]);
// Development screenshots: keep painting even when the window is covered (see devHooks).
if (!app.isPackaged && process.env.STUDIO_DEV_SHOTS) app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// Development runs next to an installed copy: their own profile, so the single-instance lock
// (which is per profile) does not quit them.
if (!app.isPackaged && process.env.STUDIO_DEV_PROFILE) app.setPath("userData", process.env.STUDIO_DEV_PROFILE);

if (!app.requestSingleInstanceLock()) app.quit();
// Starting Studio again (taskbar, Start menu) while it runs: one more window, on the coding page.
app.on("second-instance", () => createWindow("code"));
app.whenReady().then(() => createWindow());
app.on("window-all-closed", () => app.quit());

/** To every window: each page keeps only the events of its own sessions and streams (by id). */
const send = (channel: string, payload: unknown) => {
  for (const w of windows) if (!w.isDestroyed()) w.webContents.send(channel, payload);
};
/** Only our own page may call in. */
function handle(channel: string, fn: (...args: never[]) => unknown) {
  ipcMain.handle(channel, (e: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!e.senderFrame?.url.startsWith("file://")) throw new Error("forbidden");
    caller = BrowserWindow.fromWebContents(e.sender);
    return (fn as (...a: unknown[]) => unknown)(...args);
  });
}
handle("window:new", (view?: string) => {
  createWindow(view === "office" || view === "chat" || view === "create" ? view : "code");
});

// ── Login ──────────────────────────────────────────────────────────
const publicLogin = (l: Login | null) => (l ? { username: l.username ?? null, site: l.site, method: l.method } : null);
function login() {
  const l = loadLogin();
  if (!l) throw new Error("请先登录");
  return l;
}
// ── Models: Tokenly's (when signed in) + the user's own providers (docs/11) ─────────
let tokenlyCatalog: ModelInfo[] = loadLogin() ? BUILTIN_MODELS : [];
/** Tokenly's picture and video models (「创作」, docs/13), from the same catalog. */
let tokenlyMedia: { images: TokenlyImageModel[]; videos: TokenlyVideoModel[] } = { images: [], videos: [] };
/** One array, updated in place: running agents keep a reference to it. */
const catalog: ModelInfo[] = [];
function buildCatalog() {
  const own = ownModels(!!loadLogin(), tokenlyCatalog.find((m) => m.webMode === "tools")?.webPrice ?? 1);
  catalog.splice(0, catalog.length, ...(loadLogin() ? tokenlyCatalog : []), ...own);
  return catalog;
}
async function refreshCatalog() {
  const l = loadLogin();
  // The catalog is public: pasted-key logins get the live list (new models, web search modes) too.
  tokenlyCatalog = l ? await platform(l.site, l.key).models().catch(() => BUILTIN_MODELS) : [];
  tokenlyMedia = l ? await platform(l.site, l.key).media().catch(() => tokenlyMedia) : { images: [], videos: [] };
  return buildCatalog();
}
buildCatalog();
/** A model of the catalog; an own-key model whose provider is gone is an error, not a Tokenly call. */
function model(id: string): ModelInfo {
  const m = catalog.find((x) => x.id === id);
  if (m) return m;
  if (parseRef(id)) throw new Error("这个模型所在的服务商已删除，或模型没有勾选，请换一个模型");
  if (!loadLogin()) throw new Error("请先登录 Tokenly，或在「服务商」里添加自己的 key");
  return modelInfo(id, catalog);
}
const tokenlyClient = (): Client => {
  const l = loadLogin();
  return { baseUrl: apiBase(l?.site ?? SITE), key: l?.key ?? "" };
};
// Which client and which search each model uses (core setup.ts, shared with the CLI).
const { clientFor, webFor } = modelRoutes(() => (loadLogin() ? tokenlyClient() : null));

// ── 「创作」: pictures and videos (docs/13) ───────────────────────────
const creator = registerCreate({
  handle,
  send,
  win: winOf,
  tokenly: () => (loadLogin() ? { ...tokenlyClient(), key: login().key } : null),
  tokenlyMedia: () => tokenlyMedia,
});
app.whenReady().then(() => refreshCatalog().catch(() => {}));

// ── Office mode (docs/06 C, docs/08) ────────────────────────────────
const office = registerOffice({
  here,
  win: winOf,
  send,
  owner: (id, open) => (open ? owners.set(id, ownerOf()) : owners.delete(id)),
  handle,
  clientFor,
  model,
  // Search for models without a built-in one: the own provider's fallback, else Tokenly (docs/18).
  webFor: (m: ModelInfo) => (m.provider ? webFor(m) : webService(tokenlyClient())),
});

let deviceAbort: AbortController | null = null;
handle("auth:get", () => publicLogin(loadLogin()));
handle("auth:device-start", async () => {
  deviceAbort?.abort();
  const d = await startDeviceLogin(SITE);
  deviceAbort = new AbortController();
  shell.openExternal(d.verify_url);
  waitDeviceLogin(SITE, d, { signal: deviceAbort.signal })
    .then(async (l) => {
      saveLogin(l);
      await refreshCatalog();
      send("auth:changed", publicLogin(l));
    })
    .catch((e) => send("auth:error", (e as Error).message));
  return { user_code: d.user_code, verify_url: d.verify_url };
});
handle("auth:device-cancel", () => deviceAbort?.abort());
handle("auth:key", async (key: string) => {
  const k = String(key ?? "").trim();
  if (!k) throw new Error("请输入 API key");
  await checkKey(SITE, k);
  saveLogin({ key: k, site: SITE, method: "key" });
  await refreshCatalog();
  return publicLogin(loadLogin());
});
handle("auth:logout", () => {
  clearLogin();
  tokenlyCatalog = [];
  buildCatalog();
  return null;
});
handle("account:me", async () => {
  const l = loadLogin();
  return l?.method === "device" ? platform(l.site, l.key).me() : null;
});

// ── The user's own providers (docs/11) ──────────────────────────────
/** Models providers added since the last check, by provider id (checked once at startup). */
const fresh = new Map<string, string[]>();
async function checkNewModels() {
  for (const p of loadProviders()) {
    if (p.workflows || p.preset === "comfyui") continue; // ComfyUI has workflows, not a model list
    try {
      const ids = await listModels(p);
      if (!p.known) saveProvider({ ...p, known: ids }); // first check: just remember what is there
      else {
        const n = newModels(p, ids);
        if (n.length) fresh.set(p.id, n);
      }
    } catch {} // offline or the key changed: tell nothing
  }
  if (fresh.size) send("providers:new", Object.fromEntries(fresh));
}
app.whenReady().then(() => setTimeout(checkNewModels, 3000));
/** A saved provider's model list (ChatGPT 订阅: with a current access token, docs/24). */
async function listModels(p: Provider) {
  if (p.preset !== CHATGPT_PRESET) return fetchProviderModels(p.baseUrl, providerKey(p.id) ?? "", fetch, p.wire);
  return chatgptModels(await providerClient(p).token!());
}
const providerList = () => ({
  providers: loadProviders().map((p) => ({ ...p, keyHint: p.preset === CHATGPT_PRESET ? (p.account?.email ?? (providerKey(p.id) ? "已登录" : null)) : keyHint(p.id), newModels: fresh.get(p.id) ?? [] })),
  presets: PRESETS,
  tavily: usableSearch(!!loadLogin()).length > 0,
  signedIn: !!loadLogin(),
});
handle("providers:list", () => providerList());
handle("providers:save", (p: Provider, key?: string) => {
  saveProvider(p, typeof key === "string" ? key : undefined);
  if (p.id) fresh.delete(p.id); // the user has seen them in the form
  buildCatalog();
  return providerList();
});
handle("providers:delete", async (id: string) => {
  const p = loadProviders().find((x) => x.id === String(id));
  const rt = p ? providerKey(p.id) : null;
  // Sign out at OpenAI too; deleting goes ahead even when that fails (offline).
  if (p?.preset === CHATGPT_PRESET && p.account && rt) await chatgptRevoke(p.account.clientId, rt).catch(() => {});
  deleteProvider(String(id));
  buildCatalog();
  return providerList();
});
/** The provider's model list, with the key typed in the form or the stored one. */
handle("providers:fetch-models", (o: { baseUrl: string; key?: string; id?: string; wire?: "chat" | "responses" | "anthropic" }) => {
  const saved = o.id ? loadProviders().find((x) => x.id === String(o.id)) : undefined;
  if (saved?.preset === CHATGPT_PRESET) return listModels(saved);
  return fetchProviderModels(String(o.baseUrl), String(o.key || (o.id ? providerKey(String(o.id)) : "") || ""), fetch, o.wire ?? "chat");
});
/**
 * 「ChatGPT 订阅」(docs/24): sign in through the browser. A new provider gets the plan's chat models
 * ticked; signing in again keeps the ticks and the name, and only renews the tokens and the account.
 */
let chatgptAbort: AbortController | null = null;
handle("providers:chatgpt-login", async (id?: string) => {
  const old = id ? loadProviders().find((x) => x.id === String(id) && x.preset === CHATGPT_PRESET) : undefined;
  chatgptAbort?.abort();
  const ac = (chatgptAbort = new AbortController());
  const s = await chatgptSignIn({ open: (url) => shell.openExternal(url), clientId: old?.account?.clientId, signal: ac.signal });
  const pid = old?.id ?? newProviderId();
  chatgptKeep(pid, s);
  const cat = await chatgptCatalog(s.accessToken).catch(() => [] as { id: string; context?: number }[]);
  const ids = cat.map((m) => m.id);
  // One context for all of them (Provider.context): the smallest the plan lists, so none is overrun.
  const ctx = cat.map((m) => m.context ?? 0).filter((n) => n > 0);
  const preset = PRESETS.find((x) => x.id === CHATGPT_PRESET)!;
  saveProvider({
    id: pid,
    name: old?.name ?? preset.name,
    baseUrl: preset.baseUrl,
    wire: preset.wire,
    search: preset.search,
    preset: CHATGPT_PRESET,
    models: old?.models.length ? old.models : ids.filter((m) => !NON_CHAT.test(m)),
    known: [...new Set([...(old?.known ?? []), ...ids])],
    ...(ctx.length ? { context: Math.min(...ctx) } : old?.context ? { context: old.context } : {}),
    account: { clientId: s.clientId, ...(s.email ? { email: s.email } : {}) },
  });
  fresh.delete(pid);
  buildCatalog();
  return { ...providerList(), chatgptId: pid };
});
handle("providers:chatgpt-cancel", () => chatgptAbort?.abort());
/** ComfyUI (docs/15 §B): pick an exported workflow file and see what Studio found in it. */
handle("providers:comfy-import", async () => {
  const dev = !app.isPackaged && process.env.STUDIO_DEV_IMPORT; // UI tests: no native dialog
  const r = dev ? { canceled: false, filePaths: [dev] } : await dialog.showOpenDialog(winOf()!, { title: "选择 ComfyUI 导出的工作流（工作流 → 导出（API））", filters: [{ name: "ComfyUI 工作流", extensions: ["json"] }], properties: ["openFile"] });
  const file = r.filePaths[0];
  if (r.canceled || !file) return null;
  if (fs.statSync(file).size > 5_000_000) throw new Error("文件太大，不像是工作流");
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("不是 JSON 文件");
  }
  return { name: path.basename(file, path.extname(file)).slice(0, 40), ...analyzeWorkflow(raw) };
});
/** ComfyUI 「测试连接」: its version. */
handle("providers:comfy-check", (o: { baseUrl: string; key?: string; id?: string }) =>
  comfyCheck({ client: { baseUrl: String(o.baseUrl), key: String(o.key || (o.id ? providerKey(String(o.id)) : "") || ""), provider: "ComfyUI" }, image: "comfyui", video: "comfyui" }),
);
/** 「测试联网」: one small search on the user's key. */
handle("providers:probe", (o: { provider: Provider; model: string; key?: string }) =>
  probeSearch(o.provider, String(o.model), String(o.key || (o.provider.id ? providerKey(o.provider.id) : "") || "")),
);
// ── Web search services (docs/27) ───────────────────────────────────
const searchState = () => {
  const order = loadSearchOrder() ?? [{ id: "tokenly" as const }, { id: "tavily" as const }];
  return {
    services: SEARCH_SERVICES,
    order,
    keys: Object.fromEntries(SEARCH_SERVICES.map((s) => [s.id, !!searchKey(s.id)])),
    usable: usableSearch(!!loadLogin()).map((u) => u.def.id),
    signedIn: !!loadLogin(),
  };
};
handle("search:get", () => searchState());
/** The order, and keys typed in ("" deletes; absent keeps). */
handle("search:save", (order: SearchEntry[], keys?: Record<string, string>) => {
  saveSearchOrder(Array.isArray(order) ? order : []);
  for (const [id, k] of Object.entries(keys ?? {})) if (typeof k === "string") saveSearchKey(id, k);
  buildCatalog();
  return searchState();
});
/** 「测试」: one search on one service (the key typed in, else the saved one). */
handle("search:test", async (entry: SearchEntry, key?: string) => {
  const t0 = Date.now();
  try {
    const svc = entry.id === "tokenly" ? (loadLogin() ? webService(tokenlyClient()) : null) : searchService(entry, String(key || searchKey(entry.id) || ""));
    if (!svc) return { ok: false, detail: "请先登录 Tokenly" };
    const hits = await svc.search("今天的新闻");
    return { ok: hits.length > 0, detail: hits.length ? `${hits.length} 条结果，${((Date.now() - t0) / 1000).toFixed(1)} 秒；第一条：${hits[0].title}` : "没有结果" };
  } catch (e) {
    return { ok: false, detail: (e as Error).message };
  }
});
// Old renderer call: the Tavily key alone.
handle("search:tavily", (key: string) => {
  saveSearchKey("tavily", String(key ?? ""));
  buildCatalog();
  return providerList();
});
handle("models:list", () => refreshCatalog());
handle("open:external", (url: string) => {
  if (/^https?:\/\//.test(String(url))) shell.openExternal(String(url));
});

// ── Chat (synced with the web Playground for device logins) ────────────────
const sync = () => {
  const l = loadLogin();
  return l?.method === "device" ? platform(l.site, l.key) : null;
};
handle("chat:list", async () => (await sync()?.listChats()) ?? []);
handle("chat:get", async (id: string) => sync()?.getChat(String(id)) ?? null);
handle("chat:delete", async (id: string) => sync()?.deleteChat(String(id)));

const chatAborts = new Map<string, AbortController>();
/** Asks to pick up a reply that hit the output limit or was stopped (the answer is appended to it). */
const CONTINUE_PROMPT = "上一条回答在中途断开了。请从断开的地方直接接着写，不要重复已经写过的内容，也不要加开场白。";

/** Saves a Tokenly conversation to the web history; own-key ones stay on this computer (docs/11). */
async function saveChatRemote(chatId: string | null, modelId: string, all: ChatMessage[]) {
  const p = model(modelId).provider ? null : sync();
  if (!p) return { chatId, syncError: null as string | null };
  try {
    chatId ??= (await p.createChat((all.find((x) => x.role === "user")?.content ?? "").slice(0, 30), modelId)).id;
    await p.saveChat(chatId, modelId, "", all);
    return { chatId, syncError: null };
  } catch (e) {
    return { chatId, syncError: (e as Error).message };
  }
}

/**
 * `messages` ends with the question to answer, or with an unfinished reply to continue (「继续」).
 * Stopping keeps what was written so far, marked stopped (it can be continued too).
 */
handle("chat:send", async (o: { streamId: string; chatId: string | null; model: string; web: boolean; messages: ChatMessage[] }) => {
  const m = model(o.model);
  const messages = o.messages ?? [];
  const last = messages[messages.length - 1];
  if (!last) throw new Error("没有要回答的消息");
  const resume = last.role === "assistant" ? last : null;
  const items: Item[] = messages.filter((x) => !x.error).map((x) => (x.role === "user" ? { type: "user", text: x.content } : { type: "assistant", text: x.content }));
  if (resume) items.push({ type: "user", text: CONTINUE_PROMPT });
  const ac = new AbortController();
  chatAborts.set(o.streamId, ac);
  let streamed = "";
  let reply: ChatMessage;
  let cost = 0;
  try {
    // GPT searches with its own tool; other models through the platform's search tools (FTokenly docs/23).
    const r = await webTurn(clientFor(m), { model: m, system: CHAT_SYSTEM_PROMPT, items, web: !!o.web, signal: ac.signal }, (e) => {
      if (e.type === "text") streamed += e.delta;
      send("chat:event", { streamId: o.streamId, ...e });
    }, webFor(m));
    const answer = r.items.filter((i) => i.type === "assistant").map((i) => (i as { text: string }).text).join("");
    cost = costUsd(m, r.usage) + (r.searches * (m.webPrice ?? 14)) / 1000;
    reply = {
      role: "assistant",
      content: answer,
      model: m.id,
      usage: { prompt_tokens: r.usage.input, completion_tokens: r.usage.output, prompt_tokens_details: { cached_tokens: r.usage.cached }, ...(r.usage.cost !== undefined ? { cost: r.usage.cost } : {}) },
      ...(r.searches ? { searches: r.searches } : {}),
      ...(r.sources.length ? { sources: r.sources } : {}),
      ...(r.truncated ? { incomplete: "length" as const } : {}),
    };
  } catch (e) {
    if (!ac.signal.aborted || !streamed) throw e;
    // Stopped by the user: keep the part already shown (its tokens are billed but not reported).
    reply = { role: "assistant", content: streamed, model: m.id, incomplete: "stopped" };
  } finally {
    chatAborts.delete(o.streamId);
  }
  if (resume) reply = mergeReply(resume, reply);
  const all: ChatMessage[] = resume ? [...messages.slice(0, -1), reply] : [...messages, reply];
  const saved = await saveChatRemote(o.chatId, m.id, all);
  return { ...saved, reply, cost };
});

/** A continued reply: the earlier text plus the new part, usage and sources added up. */
function mergeReply(a: ChatMessage, b: ChatMessage): ChatMessage {
  const n = (u: Record<string, unknown> | undefined, k: string) => Number(u?.[k] ?? 0);
  const cached = (u: Record<string, unknown> | undefined) => Number((u?.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0);
  const usage = a.usage || b.usage ? { prompt_tokens: n(a.usage, "prompt_tokens") + n(b.usage, "prompt_tokens"), completion_tokens: n(a.usage, "completion_tokens") + n(b.usage, "completion_tokens"), prompt_tokens_details: { cached_tokens: cached(a.usage) + cached(b.usage) }, ...(a.usage?.cost !== undefined || b.usage?.cost !== undefined ? { cost: n(a.usage, "cost") + n(b.usage, "cost") } : {}) } : undefined;
  const sources = [...(a.sources ?? []), ...(b.sources ?? []).filter((s) => !a.sources?.some((x) => x.url === s.url))];
  const { incomplete: _i, ...base } = a;
  return {
    ...base,
    content: a.content + b.content,
    model: b.model ?? a.model,
    ...(usage ? { usage } : {}),
    ...((a.searches ?? 0) + (b.searches ?? 0) ? { searches: (a.searches ?? 0) + (b.searches ?? 0) } : {}),
    ...(sources.length ? { sources } : {}),
    ...(b.incomplete ? { incomplete: b.incomplete } : {}),
  };
}
/** Saves after switching versions (no model call). */
handle("chat:save", (o: { chatId: string | null; model: string; messages: ChatMessage[] }) => saveChatRemote(o.chatId, o.model, o.messages ?? []));
handle("chat:abort", (streamId: string) => chatAborts.get(String(streamId))?.abort());

// ── Coding agent ───────────────────────────────────────────────────
type Live = { agent: Agent; session: SessionData; abort: AbortController | null };
const agents = new Map<string, Live>();
const approvals = new Map<string, (a: Approval) => void>();
const budgets = new Map<string, (go: boolean) => void>();
let seq = 0;

handle("code:pick-folder", async () => {
  if (!app.isPackaged && process.env.STUDIO_DEV_FOLDER) return process.env.STUDIO_DEV_FOLDER; // UI tests: no native dialog
  const r = await dialog.showOpenDialog(winOf()!, { title: "选择项目文件夹（编程助手只能在这个文件夹里读写）", properties: ["openDirectory"] });
  return r.canceled ? null : r.filePaths[0];
});
handle("code:sessions", () => listSessions().slice(0, 50));
handle("code:delete-session", (id: string) => deleteSession(String(id)));

handle("code:start", async (o: { root?: string; resume?: string; model?: string; mode?: Mode; web?: boolean; budget?: number; image?: string | null }) => {
  if (o.resume && agents.has(String(o.resume))) throw new Error("这个会话已经在另一个窗口里打开了");
  const resumed = o.resume ? loadSession(String(o.resume)) : null;
  const root = resumed?.root ?? String(o.root ?? "");
  if (!root || !fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error("文件夹不存在");
  const session: SessionData = resumed ?? { id: newSessionId(), title: "", root, model: o.model ?? DEFAULT_AGENT_MODEL, createdAt: Date.now(), updatedAt: Date.now(), items: [], usage: { input: 0, cached: 0, output: 0 }, costUsd: 0 };
  const id = session.id;
  const first = model(o.model ?? session.model); // fails early when the model is gone
  const agent = new Agent({
    client: tokenlyClient(),
    clientFor,
    webFor,
    catalog,
    model: first.id,
    root,
    mode: o.mode ?? "auto",
    // Web search: on unless the user turned it off (docs/06 A).
    web: o.web ?? true,
    // No cost limit unless the user set one under 高级设置 (0.5.0).
    budgetUsd: typeof o.budget === "number" && o.budget > 0 ? o.budget : undefined,
    items: session.items,
    cacheKey: id,
    // Pictures (docs/13): the model picked under 「生图模型」, if any.
    image: creator.agentImage(o.image),
    // Undo for commands and 对外操作 (docs/20).
    snapshotDir: path.join(STUDIO_HOME(), "snapshots", id),
    external: session.external,
    approve: (r) =>
      new Promise<Approval>((resolve) => {
        const reqId = `a${++seq}`;
        approvals.set(reqId, resolve);
        send("code:approval", { id, reqId, ...r });
      }),
    onBudget: (spent) =>
      new Promise<boolean>((resolve) => {
        const reqId = `b${++seq}`;
        budgets.set(reqId, resolve);
        send("code:budget", { id, reqId, spent });
      }),
    onEvent: (event) => {
      if (event.type !== "items") send("code:event", { id, event });
    },
  });
  agent.cost = session.costUsd;
  agent.usage = session.usage;
  agents.set(id, { agent, session, abort: null });
  owners.set(id, ownerOf());
  return { id, root, title: session.title, model: agent.model.id, mode: agent.mode, web: agent.web, image: agent.image ? (o.image ?? null) : null, cost: agent.cost, usage: agent.usage, items: session.items, external: agent.external };
});

function save(live: Live) {
  const { agent, session } = live;
  session.items = agent.items;
  session.model = agent.model.id;
  session.usage = agent.usage;
  session.costUsd = agent.cost;
  session.external = agent.external.length ? agent.external : undefined;
  session.updatedAt = Date.now();
  if (!session.title) session.title = ((agent.items.find((i) => i.type === "user") as { text?: string } | undefined)?.text ?? "").slice(0, 60);
  if (session.items.length) saveSession(session);
}
const live = (id: string) => {
  const l = agents.get(String(id));
  if (!l) throw new Error("会话已关闭");
  return l;
};

handle("code:send", async (id: string, text: string) => {
  const l = live(id);
  if (l.abort) throw new Error("上一个任务还在进行");
  l.abort = new AbortController();
  try {
    await l.agent.send(String(text), l.abort.signal);
    return { cost: l.agent.cost };
  } catch (e) {
    send("code:event", { id, event: { type: "error", message: (e as Error).message } });
    return { cost: l.agent.cost };
  } finally {
    l.abort = null;
    save(l);
  }
});
// A message typed while a task runs: the agent reads it before its next step (0.5.0).
handle("code:inject", (id: string, text: string) => live(id).agent.inject(String(text)));
handle("code:abort", (id: string) => live(id).abort?.abort());
handle("code:approve", (reqId: string, answer: Approval) => {
  approvals.get(String(reqId))?.(["yes", "always", "no"].includes(answer) ? answer : "no");
  approvals.delete(String(reqId));
});
handle("code:budget-answer", (reqId: string, go: boolean) => {
  budgets.get(String(reqId))?.(!!go);
  budgets.delete(String(reqId));
});
handle("code:undo", (id: string, all: boolean) => {
  const c = live(id).agent.checkpoints;
  if (all) return `已撤销 ${c.undoAll()} 个文件的改动`;
  const label = c.undoLast();
  return label ? `已撤销：${label}` : "没有可撤销的改动";
});
/** 对外操作 (docs/20): pushes a git push back; the user clicked 「推回去」 on that entry. */
handle("code:revert-push", (id: string, at: number) => {
  const l = live(id);
  const op = l.agent.external.find((x) => x.at === Number(at));
  if (!op?.pushed?.length || op.reverted) throw new Error("这条记录不能推回");
  const msg = revertPush(l.session.root, op.pushed);
  if (!/失败/.test(msg)) op.reverted = true;
  save(l);
  return { message: msg, external: l.agent.external };
});
handle("code:set", (id: string, o: { model?: string; mode?: Mode; web?: boolean; image?: string | null }) => {
  const l = live(id);
  if (o.image !== undefined) l.agent.setImage(creator.agentImage(o.image));
  if (o.model) l.agent.setModel(model(o.model).id);
  if (isMode(o.mode)) l.agent.setMode(o.mode);
  if (typeof o.web === "boolean") l.agent.setWeb(o.web);
  return { model: l.agent.model.id, mode: l.agent.mode, web: l.agent.web };
});
function closeCode(id: string) {
  const l = agents.get(id);
  if (!l) return;
  l.abort?.abort();
  save(l);
  agents.delete(id);
  owners.delete(id);
}
handle("code:close", (id: string) => closeCode(String(id)));
/** A window was closed: its coding sessions and office tasks stop here and are saved. */
function closeOwned(wc: number) {
  for (const [id, w] of [...owners]) {
    if (w !== wc) continue;
    if (agents.has(id)) closeCode(id);
    else office.close(id).catch(() => {});
    owners.delete(id);
  }
}
handle("code:open-folder", (id: string) => shell.openPath(live(id).session.root));

app.on("before-quit", () => {
  for (const l of agents.values()) {
    l.abort?.abort();
    save(l);
  }
});
