import { branchInfo, fork, switchBranch } from "@tokenly-studio/core/branches";
import { useEffect, useRef, useState } from "react";
import { ToLatest, useFollow } from "./follow.tsx";
import { call, on, usd, type ChatMessage, type ChatStreamEvent, type ChatSummary, type ModelInfo } from "./bridge.ts";
import { Markdown } from "./Markdown.tsx";
import { isOwn, ModelOptions, spend, useModel, webInfo } from "./Models.tsx";

/** Plain chat; with a browser login the history is the same as the web Playground's. */
export function ChatView({ models, synced, onSpent }: { models: ModelInfo[]; synced: boolean; onSpent: () => void }) {
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Shown[]>([]);
  // The user message being edited (index) and its draft.
  const [editing, setEditing] = useState<{ i: number; text: string } | null>(null);
  const [model, setModel] = useModel(models, "chat.model", ["gpt-6.1-sol"]);
  // Web search: on by default, then whatever the user chose last time (kept in this window's storage).
  const [web, setWebState] = useState(() => localStorage.getItem("chat.web") !== "0");
  const setWeb = (v: boolean) => {
    setWebState(v);
    localStorage.setItem("chat.web", v ? "1" : "0");
  };
  const [text, setText] = useState("");
  // `base`: the unfinished reply being continued (shown before the new text).
  const [stream, setStream] = useState<{ id: string; text: string; searching: boolean; query?: string; base?: string } | null>(null);
  const [error, setError] = useState("");
  const end = useRef<HTMLDivElement>(null);
  // GPT searches with its own tool; other models through Tokenly's web search service (FTokenly docs/24);
  // own-key models with their provider's search, or Tokenly's / Tavily (docs/11).
  const { can: canWeb, title: webTitle } = webInfo(models.find((x) => x.id === model));

  const load = () => {
    if (synced) call<ChatSummary[]>("chat:list").then(setChats, () => {});
  };
  useEffect(load, [synced]);
  useEffect(
    () =>
      on<ChatStreamEvent>("chat:event", (e) => {
        setStream((s) => {
          if (!s || s.id !== e.streamId) return s;
          if (e.type === "text") return { ...s, text: s.text + e.delta, searching: false };
          if (e.type === "searching") return { ...s, searching: true, query: e.query ?? s.query };
          return s;
        });
      }),
    [],
  );
  const scroll = useFollow(end, [messages, stream?.text]);

  async function open(id: string) {
    if (stream) return;
    try {
      const c = await call<{ id: string; model: string; messages: ChatMessage[] }>("chat:get", id);
      setChatId(c.id);
      setMessages(c.messages);
      if (c.model) setModel(c.model);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  function newChat() {
    if (stream) return;
    setChatId(null);
    setMessages([]);
    setError("");
  }
  /** Answers the last message of `list` (a question, or an unfinished reply to continue). */
  async function run(list: Shown[], undo: { messages: Shown[]; text?: string }) {
    if (stream) return;
    const last = list[list.length - 1];
    const resume = last?.role === "assistant" ? last : null;
    const streamId = crypto.randomUUID();
    setError("");
    setEditing(null);
    setStream({ id: streamId, text: "", searching: false, ...(resume ? { base: resume.content } : {}) });
    setMessages(list);
    try {
      const r = await call<{ chatId: string | null; reply: ChatMessage; cost: number; syncError: string | null }>("chat:send", { streamId, chatId, model, web, messages: plain(list) });
      setMessages(resume ? [...list.slice(0, -1), { ...r.reply, cost: (resume.cost ?? 0) + r.cost }] : [...list, { ...r.reply, cost: r.cost }]);
      setChatId(r.chatId);
      if (r.syncError) setError(`同步到网页失败：${r.syncError}`);
      load();
      onSpent();
    } catch (e) {
      setMessages(undo.messages);
      if (undo.text !== undefined) setText(undo.text);
      setError((e as Error).message);
    } finally {
      setStream(null);
    }
  }
  function send() {
    scroll.follow();
    const t = text.trim();
    if (!t || stream) return;
    setText("");
    run([...messages, { role: "user", content: t }], { messages, text: t });
  }
  /** Edit (new text) or regenerate (same text) from user message `i`; the earlier version is kept. */
  function redo(i: number, t: string) {
    if (!t.trim() || stream) return;
    run(fork(messages, i, t.trim()), { messages });
  }
  async function showVersion(i: number, to: number) {
    if (stream) return;
    const next = switchBranch(messages, i, to);
    setMessages(next);
    setEditing(null);
    const r = await call<{ chatId: string | null; syncError: string | null }>("chat:save", { chatId, model, messages: plain(next) }).catch((e) => ({ chatId, syncError: (e as Error).message }));
    setChatId(r.chatId);
    if (r.syncError) setError(`同步到网页失败：${r.syncError}`);
  }

  return (
    <div className="split">
      <aside className="list">
        <button className="btn wide" onClick={newChat}>
          ＋ 新对话
        </button>
        {!synced && <div className="muted small pad">对话不保存。用浏览器登录 Tokenly 可与网页同步。</div>}
        {synced && isOwn(model) && <div className="muted small pad">用自己的 key 时，对话不上传、不同步到网页。</div>}
        {chats.map((c) => (
          <div key={c.id} className={`item ${c.id === chatId ? "on" : ""}`} onClick={() => open(c.id)}>
            <div className="t">{c.title}</div>
            <button
              className="x"
              title="删除"
              onClick={async (e) => {
                e.stopPropagation();
                await call("chat:delete", c.id).catch(() => {});
                if (c.id === chatId) newChat();
                load();
              }}
            >
              ×
            </button>
          </div>
        ))}
      </aside>
      <section className="pane">
        <header className="bar">
          <select value={model} onChange={(e) => setModel(e.target.value)} disabled={!!stream}>
            <ModelOptions models={models} />
          </select>
          <label className={`toggle ${canWeb ? "" : "off"}`} title={webTitle}>
            <input type="checkbox" checked={web && canWeb} disabled={!canWeb} onChange={(e) => setWeb(e.target.checked)} /> 联网搜索
          </label>
        </header>
        <div className="scroll">
          {!messages.length && !stream && <div className="empty">有什么可以帮你？</div>}
          {messages.map((msg, i) => {
            if (stream?.base !== undefined && i === messages.length - 1) return null; // shown below while continuing
            const v = branchInfo(messages, i);
            const lastOne = i === messages.length - 1;
            if (msg.role === "user")
              return (
                <div key={i} className="msg user">
                  {editing?.i === i ? (
                    <div className="edit-box">
                      <textarea autoFocus value={editing.text} onChange={(e) => setEditing({ i, text: e.target.value })} />
                      <div className="row">
                        <button className="btn sm" onClick={() => redo(i, editing.text)} disabled={!editing.text.trim()}>
                          发送
                        </button>
                        <button className="btn sm ghost" onClick={() => setEditing(null)}>
                          取消
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="bubble">{msg.content}</div>
                  )}
                  {!stream && editing?.i !== i && (
                    <div className="msg-tools">
                      {v && (
                        <span className="versions">
                          <button className="link" disabled={v.index === 0} onClick={() => showVersion(i, v.index - 1)} title="上一个版本">
                            ‹
                          </button>
                          {v.index + 1} / {v.count}
                          <button className="link" disabled={v.index === v.count - 1} onClick={() => showVersion(i, v.index + 1)} title="下一个版本">
                            ›
                          </button>
                        </span>
                      )}
                      <button className="link" onClick={() => setEditing({ i, text: msg.content })} title="改写这个问题重新回答，原来的版本会保留">
                        编辑
                      </button>
                    </div>
                  )}
                </div>
              );
            return (
            <div key={i} className="msg assistant">
              <Markdown text={msg.content} />
              {msg.role === "assistant" && !!msg.sources?.length && (
                <div className="meta">
                  来源：
                  {msg.sources.map((s, k) => (
                    <a key={s.url} href={s.url} title={s.title} onClick={(ev) => (ev.preventDefault(), call("open:external", s.url))}>
                      {k ? " · " : ""}
                      {hostOf(s.url)}
                    </a>
                  ))}
                </div>
              )}
              {msg.role === "assistant" && (msg.cost !== undefined || msg.searches) && (
                <div className="meta">
                  {msg.searches ? `联网搜索 ${msg.searches} 次 · ` : ""}
                  {msg.cost !== undefined
                    ? isOwn(msg.model ?? "")
                      ? spend(msg.cost, { input: Number(msg.usage?.prompt_tokens ?? 0), cached: Number((msg.usage?.prompt_tokens_details as { cached_tokens?: number } | undefined)?.cached_tokens ?? 0), output: Number(msg.usage?.completion_tokens ?? 0), cost: msg.usage?.cost as number | undefined }, true)
                      : usd(msg.cost)
                    : ""}
                </div>
              )}
              {msg.incomplete && <div className="meta warn">{msg.incomplete === "length" ? "回答太长，到了单次输出的上限，没写完。" : "已停止，后面的内容没有生成。"}</div>}
              {!stream && (
                <div className="msg-tools">
                  {lastOne && msg.incomplete && (
                    <button className="link" onClick={() => run(messages, { messages })} title="让模型从断开的地方接着写">
                      继续
                    </button>
                  )}
                  {messages[i - 1]?.role === "user" && (
                    <button className="link" onClick={() => redo(i - 1, messages[i - 1].content)} title="重新回答，原来的回答会保留，可以切换查看">
                      重新生成
                    </button>
                  )}
                  <button className="link" onClick={() => navigator.clipboard.writeText(msg.content)}>
                    复制
                  </button>
                </div>
              )}
            </div>
            );
          })}
          {stream && (
            <div className="msg assistant">
              {stream.searching && <div className="muted small">{stream.query ? `正在搜索：${stream.query}` : "正在搜索网页…"}</div>}
              {stream.base !== undefined && <Markdown text={stream.base + stream.text} />}
              {stream.base === undefined && (stream.text ? <Markdown text={stream.text} /> : <span className="spinner" />)}
              {stream.base !== undefined && !stream.text && <span className="spinner" />}
            </div>
          )}
          <ToLatest {...scroll} />
          <div ref={end} />
        </div>
        {error && <div className="error inline">{error}</div>}
        <footer className="composer">
          <textarea
            value={text}
            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                send();
              }
            }}
          />
          {stream ? (
            <button className="btn danger" onClick={() => call("chat:abort", stream.id)}>
              停止
            </button>
          ) : (
            <button className="btn" onClick={send} disabled={!text.trim()}>
              发送
            </button>
          )}
        </footer>
      </section>
    </div>
  );
}

/** Site name of a source link (example.com). */
function hostOf(u: string) {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
}

/** A message as shown: `cost` is this window's own note, never saved. */
type Shown = ChatMessage & { cost?: number };
/** Messages as saved: without the local cost notes, also inside other versions. */
function plain(list: Shown[]): ChatMessage[] {
  return list.map(({ cost: _c, branches, ...m }) => ({ ...m, ...(branches ? { branches: branches.map((b) => plain(b)) } : {}) }));
}
