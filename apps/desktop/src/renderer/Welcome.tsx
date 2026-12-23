// First start (docs/26 step 1): choose where the models come from. Tokenly first and recommended
// (user, 2026-12-23: 「还是要保留一点点小小的特权」), the others side by side, and a way to skip.
import { useState } from "react";
import { call } from "./bridge.ts";
import logo from "./logo.svg";

export function Welcome({ onTokenly, onOwn, onChatgpt, onSkip }: { onTokenly: () => void; onOwn: () => void; onChatgpt: () => void; onSkip: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function chatgpt() {
    setError("");
    setBusy(true);
    try {
      await call("providers:chatgpt-login");
      onChatgpt();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="login">
      <div className="login-card">
        <div className="brand">
          <img className="logo" src={logo} alt="" /> Tokenly Studio
        </div>
        <p className="muted">开源的 AI 编程与办公助手。先选一个模型服务商，之后随时可以在「服务商」里添加更多。</p>

        <button className="btn wide" onClick={onTokenly} disabled={busy}>
          Tokenly <span className="tag">推荐</span>
        </button>
        <div className="muted small">一个账号用 GPT、Claude、Gemini、千问等主流模型，自带联网搜索，按用量从余额扣费；对话和网页同步。</div>

        <button className="btn ghost wide" onClick={chatgpt} disabled={busy}>
          {busy ? "已在浏览器打开 ChatGPT 登录页…" : "使用 ChatGPT 登录"}
        </button>
        <div className="muted small">用你的 ChatGPT 订阅（Go / Plus / Pro / Business）额度，不用 API key。</div>
        {busy && (
          <button
            className="link small"
            onClick={() => {
              call("providers:chatgpt-cancel");
              setBusy(false);
            }}>
            取消
          </button>
        )}

        <button className="btn ghost wide" onClick={onOwn} disabled={busy} title="OpenAI、Anthropic、Google Gemini、DeepSeek、千问、Kimi、智谱、OpenRouter、本机 Ollama 等">
          使用其他平台的 API key
        </button>
        <div className="muted small">OpenAI、Anthropic、Gemini、DeepSeek、千问、Kimi、智谱、OpenRouter、本机 Ollama 等，费用由那个平台计。</div>

        {error && <div className="error">{error}</div>}
        <button className="link small" onClick={onSkip} disabled={busy}>
          先跳过，进去看看
        </button>
      </div>
    </div>
  );
}
