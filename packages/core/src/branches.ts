/**
 * Message branches in a conversation (docs/14 §分支): editing a question or regenerating an answer keeps the
 * earlier version, and the user can switch between them. The shown path stays a plain list of messages (what
 * the web Playground reads); the other versions hang off the user message where they split.
 */
import type { ChatMessage } from "./platform.ts";

/** At most this many versions at one place; the oldest goes first. */
export const MAX_BRANCHES = 10;

const bare = ({ branches: _b, branch: _n, ...m }: ChatMessage): ChatMessage => m;

/** All versions from user message `i` on, in order, and which one is shown. */
export function versionsAt(messages: ChatMessage[], i: number): { all: ChatMessage[][]; current: number } {
  const head = messages[i];
  const others = head.branches ?? [];
  const current = Math.max(0, Math.min(head.branch ?? others.length, others.length));
  const shown = [bare(head), ...messages.slice(i + 1)];
  return { all: [...others.slice(0, current), shown, ...others.slice(current)], current };
}

function withVersions(messages: ChatMessage[], i: number, all: ChatMessage[][], current: number): ChatMessage[] {
  const [head, ...rest] = all[current];
  const others = all.filter((_, k) => k !== current).map(([h, ...r]) => [bare(h), ...r]);
  return [...messages.slice(0, i), { ...bare(head), ...(others.length ? { branches: others, branch: current } : {}) }, ...rest];
}

/** "2 / 3" data for user message `i`; null when it has a single version. */
export function branchInfo(messages: ChatMessage[], i: number): { index: number; count: number } | null {
  const m = messages[i];
  if (m?.role !== "user" || !m.branches?.length) return null;
  const { all, current } = versionsAt(messages, i);
  return { index: current, count: all.length };
}

/** Shows version `to` of user message `i`. */
export function switchBranch(messages: ChatMessage[], i: number, to: number): ChatMessage[] {
  const { all } = versionsAt(messages, i);
  if (to < 0 || to >= all.length) return messages;
  return withVersions(messages, i, all, to);
}

/**
 * Starts a new version at user message `i` with question `text` (edit, or the same text to regenerate):
 * the result ends with that user message, ready for the new answer. Earlier versions are kept.
 */
export function fork(messages: ChatMessage[], i: number, text: string): ChatMessage[] {
  let { all } = versionsAt(messages, i);
  all = [...all, [{ role: "user", content: text }]];
  if (all.length > MAX_BRANCHES) all = all.slice(all.length - MAX_BRANCHES);
  return withVersions(messages, i, all, all.length - 1);
}
