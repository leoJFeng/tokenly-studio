import { useCallback, useEffect, useState } from "react";
import { call, on, usd, type LoginInfo, type Me, type ModelInfo } from "./bridge.ts";
import { ChatView } from "./ChatView.tsx";
import { CodeView } from "./CodeView.tsx";
import { CreateView } from "./CreateView.tsx";
import { Login } from "./Login.tsx";
import { OfficeView } from "./OfficeView.tsx";
import { Providers, type ProviderState } from "./Providers.tsx";
import { Welcome } from "./Welcome.tsx";
import logo from "./logo.svg";

export type Tab = "office" | "code" | "chat" | "create";
const TABS: Tab[] = ["office", "code", "chat", "create"];
/** The page a window opens on: a new window (docs/25) says which in its address, the first one starts on 编程. */
const firstTab = (): Tab => {
  const v = new URLSearchParams(location.search).get("view") as Tab | null;
  return v && TABS.includes(v) ? v : "code";
};
/** One more window, on the page shown here: its own sessions, models and folders (docs/25). */
const newWindow = (tab: Tab) => void call("window:new", tab).catch(() => {});

export function App() {
  const [login, setLogin] = useState<LoginInfo | undefined>(undefined);
  const [me, setMe] = useState<Me | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [tab, setTab] = useState<Tab>(firstTab);
  // The user's own providers (docs/11): with at least one, Studio works without a Tokenly login.
  const [own, setOwn] = useState<number | undefined>(undefined);
  const [showLogin, setShowLogin] = useState(false);
  // First start: 「选择服务商」 (Welcome) until one is set up or the user skips (docs/26).
  const [skipped, setSkipped] = useState(() => localStorage.getItem("welcome.skipped") === "1");
  const [showProviders, setShowProviders] = useState(false);
  // Providers that added models since the last check (main process, at startup).
  const [newCount, setNewCount] = useState(0);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        newWindow(tab);
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [tab]);
  useEffect(() => on<Record<string, string[]>>("providers:new", (m) => setNewCount(Object.values(m).reduce((n, l) => n + l.length, 0))), []);

  const refreshMe = useCallback(() => {
    call<Me | null>("account:me").then(setMe, () => setMe(null));
  }, []);
  useEffect(() => {
    call<LoginInfo>("auth:get").then(setLogin, () => setLogin(null));
    call<ProviderState>("providers:list").then((s) => setOwn(s.providers.length), () => setOwn(0));
  }, []);
  useEffect(() => {
    if (login === undefined || own === undefined) return;
    if (login) refreshMe();
    else setMe(null);
    call<ModelInfo[]>("models:list").then(setModels, () => {});
  }, [login, own, refreshMe]);

  const providers = showProviders && (
    <Providers
      onClose={() => setShowProviders(false)}
      onTokenly={() => (setShowProviders(false), setShowLogin(true))}
      onChanged={(s) => {
        setOwn(s.providers.length);
        setNewCount(s.providers.reduce((n, p) => n + (p.newModels?.length ?? 0), 0));
        call<ModelInfo[]>("models:list").then(setModels, () => {});
      }}
    />
  );
  if (login === undefined || own === undefined) return null;
  const loginPage = (
    <Login
      onDone={(l) => {
        setLogin(l);
        setShowLogin(false);
      }}
      onOwn={() => setShowProviders(true)}
      onBack={own ? () => setShowLogin(false) : undefined}
    />
  );
  // First start, nothing to work with yet: choose a provider (Tokenly's login page when chosen).
  if (!login && !own && !skipped)
    return (
      <>
        {showLogin ? (
          <Login onDone={(l) => (setLogin(l), setShowLogin(false))} onOwn={() => setShowProviders(true)} onBack={() => setShowLogin(false)} />
        ) : (
          <Welcome
            onTokenly={() => setShowLogin(true)}
            onOwn={() => setShowProviders(true)}
            onChatgpt={() => call<ProviderState>("providers:list").then((s) => setOwn(s.providers.length))}
            onSkip={() => (localStorage.setItem("welcome.skipped", "1"), setSkipped(true))}
          />
        )}
        {providers}
      </>
    );

  return (
    <div className="app">
      <nav className="rail">
        <img className="logo" src={logo} alt="Tokenly" />
        <button className={tab === "office" ? "on" : ""} onClick={() => setTab("office")} title="办公助手：数据分析、信息提取、报告与汇报制作">
          <span className="ic">📊</span>
          办公
        </button>
        <button className={tab === "code" ? "on" : ""} onClick={() => setTab("code")} title="编程助手">
          <span className="ic">{"</>"}</span>
          编程
        </button>
        <button className={tab === "chat" ? "on" : ""} onClick={() => setTab("chat")} title="对话">
          <span className="ic">💬</span>
          对话
        </button>
        <button className={tab === "create" ? "on" : ""} onClick={() => setTab("create")} title="创作：生成图片和视频">
          <span className="ic">🎨</span>
          创作
        </button>
        <div className="grow" />
        <button onClick={() => newWindow(tab)} title="新窗口（Ctrl+Shift+N）：再开一个窗口，可以用别的模型、在别的文件夹里同时干活">
          <span className="ic">⧉</span>
          新窗口
        </button>
        <button className={showProviders ? "on" : ""} onClick={() => setShowProviders(true)} title="服务商：用其他平台的 API key">
          <span className="ic">🔑</span>
          服务商
          {newCount > 0 && <span className="badge" title={`服务商新增了 ${newCount} 个模型`}>{newCount}</span>}
        </button>
        {login ? (
          // Tokenly's small privilege (docs/26): the account and its balance stay here; a click opens the console.
          <div className="account" title={`${login.site}（点击打开 Tokenly 控制台）`}>
            <button className="name link" onClick={() => call("open:external", login.site)}>
              {me?.username ?? login.username ?? "API key"}
            </button>
            {me && <div className="bal">{usd(me.balance_usd)}</div>}
            <button
              className="link small"
              onClick={async () => {
                await call("auth:logout");
                setLogin(null);
              }}
            >
              退出
            </button>
          </div>
        ) : (
          <div className="account">
            <div className="muted small">{own ? `${own} 个服务商` : "还没有服务商"}</div>
            <button className="link small" onClick={() => setShowLogin(true)}>
              登录 Tokenly
            </button>
          </div>
        )}
      </nav>
      <main className="main">
        <div hidden={tab !== "office"} className="fill">
          <OfficeView models={models} onSpent={refreshMe} />
        </div>
        <div hidden={tab !== "code"} className="fill">
          <CodeView models={models} onSpent={refreshMe} />
        </div>
        <div hidden={tab !== "chat"} className="fill">
          <ChatView models={models} synced={login?.method === "device"} onSpent={refreshMe} />
        </div>
        <div hidden={tab !== "create"} className="fill">
          <CreateView models={models} onSpent={refreshMe} onProviders={() => setShowProviders(true)} />
        </div>
      </main>
      {/* Logging in while working (own providers): over the pages, so open sessions, running tasks and the chosen models stay as they are. */}
      {showLogin && <div className="login-over">{loginPage}</div>}
      {providers}
    </div>
  );
}
