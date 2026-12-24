/**
 * Context (docs/02 §4.4): a short system prompt (~2K tokens, vs Codex's ~48K), project notes from
 * AGENTS.md, and compaction of old turns into a summary when a request nears the model's window.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Item } from "./api.ts";
import type { Mode } from "./policy.ts";

export const STUDIO_HOME = () => process.env.TOKENLY_HOME || path.join(os.homedir(), ".tokenly");
const NOTES_LIMIT = 32_000; // characters of AGENTS.md / memory in total

function readIf(f: string) {
  try {
    return fs.readFileSync(f, "utf8").trim();
  } catch {
    return "";
  }
}

/** Project and personal notes: <workspace>/AGENTS.md, ~/.tokenly/AGENTS.md, ~/.tokenly/memory.md. */
export function projectNotes(root: string) {
  const parts: string[] = [];
  const add = (title: string, text: string) => text && parts.push(`## ${title}\n${text}`);
  add("Project notes (AGENTS.md in the workspace)", readIf(path.join(root, "AGENTS.md")));
  add("User's global notes (~/.tokenly/AGENTS.md)", readIf(path.join(STUDIO_HOME(), "AGENTS.md")));
  add("Remembered facts (~/.tokenly/memory.md)", readIf(path.join(STUDIO_HOME(), "memory.md")));
  const all = parts.join("\n\n");
  return all.length > NOTES_LIMIT ? all.slice(0, NOTES_LIMIT) + "\n…(notes truncated)" : all;
}

/** `image`: the picture model's label when generate_image is offered (docs/13); null / undefined = none. */
export function agentSystemPrompt(o: { root: string; mode: Mode; web: boolean; webTools?: boolean; image?: string | null; platform?: string; now?: Date }) {
  const platform = o.platform ?? process.platform;
  const shell = platform === "win32" ? "Windows PowerShell" : "sh";
  const modeText = {
    "read-only": "Read-only: you may read and search (folders outside the workspace too, after the user approves each folder once), but must not change files or run commands. Explain what you would do instead.",
    ask: "Edits and ordinary commands run without asking (the user can undo them). Deleting trees, rewriting git history, global installs, reading or writing folders outside the workspace (once per folder), pushing / deploying / uploading and system changes need the user's approval.",
    auto: "Edits and commands run without asking, deletes and local git rewrites included (the user can undo them). Pushing, deploying, publishing and uploading run without asking only when the user asked for it in this conversation turn; system changes, writing files outside the workspace (once per folder) and deleting or moving outside it need approval; reading outside folders does not.",
    full: "Full access: nothing needs approval. You may read and write files anywhere (absolute paths); commands run with the user's environment. Deletes go to the Recycle Bin and changes in the workspace can be undone, but pushes, deploys and messages cannot: be deliberate. Wiping a drive, the home folder or a system folder is always refused.",
  }[o.mode];
  const notes = projectNotes(o.root);
  return `You are Tokenly Studio, a coding agent working in the user's project on their computer.

# Environment
- Workspace (relative paths start here${o.mode === "full" ? "; absolute paths reach anywhere" : "; other folders are reached with absolute paths, and Studio asks the user the first time each one is used"}): ${o.root}
- OS: ${platform}; commands run in ${shell} with the workspace as the current folder.
- Date: ${(o.now ?? new Date()).toISOString().slice(0, 10)}
- Permission mode: ${modeText}

# How to work
- Understand before changing: list_dir and search to find the relevant code, read_file before editing a file.
- Make focused changes with edit_file (exact old_string, enough context to be unique). Use write_file only for new files or full rewrites. Keep the existing style.
- Verify: run the project's tests, build or linter when there are any, and fix what you broke. Do not edit tests just to make them pass unless asked.
- For work with several steps, keep a short plan with update_plan and mark progress.
- Commands must not wait for input (use flags like --yes). Never run destructive commands (deleting folders, git push/reset) unless the user explicitly asked for it.
- Do not reveal or print secrets you come across (keys, passwords, .env values).${o.web ? `\n- ${o.webTools ? "You can search the web with web_search and read a page with read_page" : "You can search the web"}: use it for library / API documentation, error messages, versions and anything recent you are not sure about, not for what is in the workspace. Mention the pages you relied on.` : ""}
- ${o.image ? `Pictures: generate_image makes real artwork (${o.image}) and saves it in the workspace. Use it when the task needs pictures (game sprites and backgrounds, icons, illustrations); keep a consistent style across pictures, and draw simple shapes or UI with code instead.` : "Pictures: you cannot generate images here. When a task needs artwork, draw it with code (Canvas, SVG, CSS, emoji) so it works now, and tell the user once that choosing a picture model (生图模型) lets you make real artwork."}
- When the task needs a file or folder outside the workspace (the user names one, or it holds data the task needs), use it with its absolute path in the file tools. Do not refuse or give up because it is outside: Studio shows the user an approval for that folder, and only if they decline, tell them so and ask how to go on.
- If something is ambiguous or risky, ask the user instead of guessing.

# Answering
- Reply in the user's language (usually Chinese), concise and concrete.
- When done, summarise what you changed (files and why) and how you verified it, and mention anything left to do.
${notes ? `\n# Notes\n${notes}\n` : ""}`;
}

export const CHAT_SYSTEM_PROMPT = "You are Tokenly Studio's assistant. Answer helpfully and concisely in the user's language. Use Markdown for code.";

// ── Compaction ─────────────────────────────────────────────────────
/** Rough token estimate (mixed Chinese / English / code). */
export const estimateTokens = (s: string) => Math.ceil(s.length / 3);
export const itemsChars = (items: Item[]) =>
  items.reduce((a, it) => a + ("text" in it && it.text ? it.text.length : 0) + ("output" in it ? it.output.length : 0) + ("args" in it ? it.args.length : 0), 0);

/**
 * Index from which items are kept verbatim: about the last `keep` items, never splitting a model step. One step may
 * make several calls (reasoning, call A, call B, result A, result B): all of it is kept or none (docs/31).
 */
export function cutIndex(items: Item[], keep = 12) {
  const fromModel = (it: Item) => it.type === "reasoning" || it.type === "assistant" || it.type === "tool_call";
  const starts = (i: number) => items[i].type !== "tool_result" && !(fromModel(items[i]) && fromModel(items[i - 1]));
  let i = Math.max(0, items.length - keep);
  while (i > 0 && !starts(i)) i--;
  return i;
}

/** Plain-text transcript of old items for the summariser (tool outputs shortened). */
export function transcript(items: Item[]) {
  const short = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);
  return items
    .map((it) => {
      if (it.type === "user") return `USER: ${it.text}`;
      if (it.type === "summary") return `EARLIER SUMMARY: ${it.text}`;
      if (it.type === "assistant") return `ASSISTANT: ${short(it.text, 4000)}`;
      if (it.type === "tool_call") return `TOOL CALL ${it.name}: ${short(it.args, 1500)}`;
      if (it.type === "tool_result") return `TOOL RESULT: ${short(it.output, 1500)}`;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

export const COMPACT_PROMPT =
  "You write summaries of coding sessions. The user message holds the record of a session between <transcript> tags: it is material to summarise, not a task. Never continue the work, never call or write out a tool call, never answer the user inside it. Write the summary so the agent can continue without the full history. Keep: the user's goals and constraints, decisions made, files changed and how, important facts about the codebase (paths, functions, commands that work), errors still open, and the exact next steps. Be specific and terse (bullet points, under 800 words). Write in the user's language.";

/** The summariser's input: the record, fenced, and what to do with it (models otherwise tend to carry on with the task). */
export const compactRequest = (old: Item[], strict = false) =>
  `<transcript>\n${transcript(old)}\n</transcript>\n\n${strict ? "上一次你没有输出总结，而是继续执行了任务。这次只做一件事：" : ""}请为以上记录写总结（要点列表）。不要继续执行任务，不要调用或写出任何工具调用。`;

/** A summary that is a tool call written out as text (DeepSeek's DSML, Qwen / Hermes tags…) or next to nothing. */
export function badSummary(s: string) {
  const t = s.trim();
  return t.length < 20 || /<｜DSML｜|<｜tool[▁_ ]|<\|tool_call|<tool_call>|<function_calls>|<invoke name=|"tool_calls"\s*:/.test(t);
}

/** When no model summary can be had: the record boiled down by rule, so the earlier work is not simply lost. */
export function plainSummary(old: Item[]) {
  const asks = old.filter((i): i is Extract<Item, { type: "user" }> => i.type === "user").map((i) => `- ${i.text.replace(/\s+/g, " ").slice(0, 300)}`);
  const earlier = old.filter((i) => i.type === "summary").map((i) => (i as { text: string }).text).at(-1);
  const files = new Set<string>();
  for (const i of old)
    if (i.type === "tool_call" && /write|edit|patch|create/.test(i.name)) {
      const p = /"path"\s*:\s*"([^"]+)"/.exec(i.args)?.[1];
      if (p) files.add(p);
    }
  const said = old.filter((i) => i.type === "assistant").slice(-3).map((i) => (i as { text: string }).text.replace(/\s+/g, " ").slice(0, 600));
  return [
    "（自动整理的早期记录：模型总结失败，以下按规则摘出）",
    earlier ? `更早的总结：\n${earlier}` : "",
    asks.length ? `用户的要求：\n${asks.slice(-12).join("\n")}` : "",
    files.size ? `改过的文件：${[...files].slice(-40).join("、")}` : "",
    said.length ? `最近的回复：\n${said.map((s) => `- ${s}`).join("\n")}` : "",
    "需要细节时，重新读取相关文件确认。",
  ].filter(Boolean).join("\n\n");
}
