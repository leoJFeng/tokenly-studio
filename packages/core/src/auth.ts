/**
 * Login (docs/02 §2). The key lives in the OS credential store (Windows Credential Manager / macOS
 * Keychain), never in a plain file. Device login: the browser approves, the platform hands this
 * computer its own key. Pasting an existing key also works (no history sync, no account balance).
 */
import os from "node:os";
import { Entry } from "@napi-rs/keyring";

// TOKENLY_VAULT lets development runs use their own slot instead of the real login.
export const SERVICE = process.env.TOKENLY_VAULT || "tokenly-studio";
export const DEFAULT_SITE = "https://viptokenly.com";

export type Login = { key: string; site: string; username?: string; method: "device" | "key" };

/** Credential store; replaceable in tests. */
export type Vault = { get(name: string): string | null; set(name: string, value: string): void; delete(name: string): void };
export const osVault: Vault = {
  get: (name) => {
    try {
      return new Entry(SERVICE, name).getPassword() ?? null;
    } catch {
      return null;
    }
  },
  set: (name, value) => new Entry(SERVICE, name).setPassword(value),
  delete: (name) => {
    try {
      new Entry(SERVICE, name).deletePassword();
    } catch {}
  },
};

export function loadLogin(v: Vault = osVault): Login | null {
  const raw = v.get("login");
  if (!raw) return null;
  try {
    const l = JSON.parse(raw) as Login;
    return l.key ? l : null;
  } catch {
    return null;
  }
}
export const saveLogin = (l: Login, v: Vault = osVault) => v.set("login", JSON.stringify(l));
export const clearLogin = (v: Vault = osVault) => v.delete("login");

export const apiBase = (site: string) => site.replace(/\/+$/, "") + "/v1";

// ── Device login (needs the platform side, FTokenly docs/14) ────────────────
export type DeviceStart = { device_code: string; user_code: string; verify_url: string; interval: number; expires_in: number };
export async function startDeviceLogin(site: string, f: typeof fetch = fetch): Promise<DeviceStart> {
  const r = await f(`${site}/api/device/code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client: "studio", device: os.hostname().slice(0, 40) }) });
  const j = (await r.json().catch(() => ({}))) as Partial<DeviceStart> & { error?: { message?: string } };
  if (!r.ok || !j.device_code) throw new Error(j.error?.message ?? `平台暂不支持设备登录（${r.status}），可以用 tokenly login --key 粘贴 API key`);
  return j as DeviceStart;
}

/** Polls until the user approves in the browser; resolves with the login, or throws on expiry / denial. */
export async function waitDeviceLogin(site: string, d: DeviceStart, o: { signal?: AbortSignal; fetch?: typeof fetch } = {}): Promise<Login> {
  const f = o.fetch ?? fetch;
  const until = Date.now() + d.expires_in * 1000;
  while (Date.now() < until) {
    if (o.signal?.aborted) throw new Error("已取消");
    await new Promise((res) => setTimeout(res, Math.max(1, d.interval) * 1000));
    const r = await f(`${site}/api/device/token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_code: d.device_code }) });
    const j = (await r.json().catch(() => ({}))) as { status?: string; key?: string; username?: string; error?: { message?: string } };
    if (j.key) return { key: j.key, site, username: j.username, method: "device" };
    if (j.status === "pending" || r.status === 428) continue;
    throw new Error(j.error?.message ?? (j.status === "denied" ? "已在网页上拒绝" : `登录失败（${r.status}）`));
  }
  throw new Error("登录超时，请重试");
}

/** Checks a key with a cheap call (lists models). */
export async function checkKey(site: string, key: string, f: typeof fetch = fetch) {
  const r = await f(`${apiBase(site)}/models`, { headers: { Authorization: `Bearer ${key}` } });
  if (r.status === 401) throw new Error("key 无效或已被吊销");
  if (!r.ok) throw new Error(`无法连接 ${site}（${r.status}）`);
  const j = (await r.json()) as { data?: { id: string }[] };
  return (j.data ?? []).map((m) => m.id);
}
