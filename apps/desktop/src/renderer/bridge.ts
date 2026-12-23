// Typed access to the main process (preload exposes window.studio).
import type { AgentEvent, ApprovalRequest, Chat, ChatMessage, ChatSummary, ExternalOp, Item, Me, Mode, ModelInfo, SessionSummary } from "@tokenly-studio/core";

export type { AgentEvent, Chat, ChatMessage, ChatSummary, ExternalOp, Item, Me, Mode, ModelInfo, SessionSummary };
export type LoginInfo = { username: string | null; site: string; method: "device" | "key" } | null;
type Bridge = { call: (channel: string, ...args: unknown[]) => Promise<unknown>; on: (channel: string, cb: (p: unknown) => void) => () => void };
const w = window as unknown as { studio: Bridge };

/** Calls the main process; errors come back as plain Chinese messages. */
export async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await w.studio.call(channel, ...args)) as T;
  } catch (e) {
    throw new Error(String((e as Error).message).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""));
  }
}
export const on = <T,>(channel: string, cb: (p: T) => void) => w.studio.on(channel, cb as (p: unknown) => void);

export type ChatStreamEvent = { streamId: string; type: "text"; delta: string } | { streamId: string; type: "searching"; query?: string } | { streamId: string; type: "tool_call" };
export type CodeEvent = { id: string; event: AgentEvent | { type: "error"; message: string } };
export type ApprovalAsk = ApprovalRequest & { id: string; reqId: string };
export type BudgetAsk = { id: string; reqId: string; spent: number };
export type CodeStart = { id: string; root: string; title: string; model: string; mode: Mode; web: boolean; cost: number; usage?: { input: number; cached: number; output: number; cost?: number }; items: Item[]; external?: ExternalOp[] };

export const usd = (n: number) => (n > 0 && n < 0.0001 ? "<$0.0001" : `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`);
