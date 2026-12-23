import { useEffect, useState } from "react";
import { call, on, type LoginInfo } from "./bridge.ts";
import logo from "./logo.svg";

/** Sign in: approve in the browser (device login), or paste an API key. */
export function Login({ onDone, onOwn, onBack }: { onDone: (l: LoginInfo) => void; onOwn: () => void; onBack?: () => void }) {
  const [code, setCode] = useState<{ user_code: string; verify_url: string } | null>(null);
  const [useKey, setUseKey] = useState(false);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const off1 = on<LoginInfo>("auth:changed", (l) => onDone(l));
    const off2 = on<string>("auth:error", (m) => {
      setError(m);
      setCode(null);
    });
    return () => {
      off1();
      off2();
    };
  }, [onDone]);

  async function device() {
    setError("");
    setBusy(true);
    try {
      setCode(await call("auth:device-start"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function submitKey() {
    setError("");
    setBusy(true);
    try {
      onDone(await call<LoginInfo>("auth:key", key));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setKey("");
    }
  }

  return (
    <div className="login">
      <div className="login-card">
        <div className="brand">
          <img className="logo" src={logo} alt="" /> Tokenly Studio
        </div>
        <p className="muted">用你的 Tokenly 账号对话、让编程助手在本地项目里干活。费用从账号余额按用量扣。</p>
        {!useKey ? (
          code ? (
            <div className="device">
              <div className="muted">已在浏览器打开确认页，请核对登录码后点「允许」：</div>
              <div className="user-code">{code.user_code}</div>
              <div className="muted small">
                没有自动打开？
                <button className="link" onClick={() => call("open:external", code.verify_url)}>
                  点这里打开
                </button>
              </div>
              <div className="row">
                <span className="spinner" /> 等待确认…
                <button
                  className="link"
                  onClick={() => {
                    call("auth:device-cancel");
                    setCode(null);
                  }}
                >
                  取消
                </button>
              </div>
            </div>
          ) : (
            <button className="btn wide" onClick={device} disabled={busy}>
              用浏览器登录
            </button>
          )
        ) : (
          <div className="col">
            <input className="input" type="password" placeholder="粘贴 API key（sk-…）" value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === "Enter" && submitKey()} autoFocus />
            <button className="btn wide" onClick={submitKey} disabled={busy || !key.trim()}>
              登录
            </button>
            <div className="muted small">用 API key 登录时，对话记录只保存在本机，不同步到网页。</div>
          </div>
        )}
        {error && <div className="error">{error}</div>}
        <button className="link small" onClick={() => setUseKey(!useKey)}>
          {useKey ? "← 用浏览器登录" : "使用 Tokenly API key 登录"}
        </button>
        <div className="or muted small">或者</div>
        <button className="btn ghost wide" onClick={onOwn} title="DeepSeek、千问、Kimi、智谱、OpenRouter、本机 Ollama 等 OpenAI 兼容接口">
          使用其他平台的 API key
        </button>
        <div className="muted small">不登录 Tokenly 也能用：填入你在其他平台的 key，费用由那个平台计。</div>
        {onBack && (
          <button className="link small" onClick={onBack}>
            ← 返回
          </button>
        )}
      </div>
    </div>
  );
}
