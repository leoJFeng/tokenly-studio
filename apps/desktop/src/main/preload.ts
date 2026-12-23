/**
 * The only bridge between the window and the main process (docs/04): a fixed list of calls and events.
 * The page gets no Node APIs, no ipcRenderer, nothing else.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

const CALLS = new Set([
  "auth:get", "auth:device-start", "auth:device-cancel", "auth:key", "auth:logout",
  "account:me", "models:list", "open:external", "window:new",
  "providers:list", "providers:save", "providers:delete", "providers:fetch-models", "providers:comfy-import", "providers:comfy-check", "providers:probe", "providers:chatgpt-login", "providers:chatgpt-cancel", "search:tavily", "search:get", "search:save", "search:test",
  "chat:list", "chat:get", "chat:delete", "chat:send", "chat:save", "chat:abort",
  "code:pick-folder", "code:sessions", "code:delete-session", "code:start", "code:send", "code:inject", "code:abort",
  "code:approve", "code:budget-answer", "code:undo", "code:revert-push", "code:set", "code:close", "code:open-folder",
  "create:models", "create:list", "create:pick-images", "create:image", "create:video", "create:delete", "create:save-as", "create:export", "create:show",
  "office:pick-folder", "office:sessions", "office:delete-session", "office:start", "office:send", "office:answer", "office:budget-answer", "office:abort", "office:close", "office:open", "office:show", "office:notes-get", "office:notes-set", "office:add-image", "office:preview", "office:export-pdf", "office:organize-answer", "office:undo",
]);
const EVENTS = new Set(["providers:new", "auth:changed", "auth:error", "chat:event", "code:event", "code:approval", "code:budget", "office:event", "office:ask", "office:budget", "office:organize", "office:changed", "create:changed"]);

// Development screenshots (the handler only exists when STUDIO_DEV_SHOTS is set on an unpackaged build).
contextBridge.exposeInMainWorld("__shot", (name: string) => ipcRenderer.invoke("dev:shot", name).catch(() => {}));

contextBridge.exposeInMainWorld("studio", {
  call: (channel: string, ...args: unknown[]) => {
    if (!CALLS.has(channel)) return Promise.reject(new Error(`unknown call ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on: (channel: string, cb: (payload: unknown) => void) => {
    if (!EVENTS.has(channel)) return () => {};
    const fn = (_e: IpcRendererEvent, payload: unknown) => cb(payload);
    ipcRenderer.on(channel, fn);
    return () => ipcRenderer.removeListener(channel, fn);
  },
});
