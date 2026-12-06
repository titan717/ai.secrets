/**
 * Normalized coding-agent protocol used by the device WebSocket (`/v1/agent/ws`).
 * Every CLI runner (Claude Code, Cursor, Codex) maps its native stream onto these events,
 * so the Mercury app renders all of them with one run view.
 */

export type AgentKind = "claude" | "cursor" | "codex";

/** Approval policy chosen in the composer. Mapped per CLI; never maps to a sandbox-free bypass. */
export type ApprovalMode = "ask" | "edits" | "all" | "plan";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AgentConfig {
  model?: string;
  mode: ApprovalMode;
  effort?: Effort;
  /** Extended thinking on (default) or off. */
  thinking: boolean;
}

export type AgentEvent =
  | { type: "session"; agentSessionId: string; model?: string; cwd: string; tools?: string[] }
  | { type: "user"; text: string; uuid: string }
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  | { type: "tool"; id: string; name: string; input: unknown; title?: string }
  | { type: "tool_result"; id: string; output: string; error?: boolean }
  | { type: "permission"; id: string; tool: string; input: unknown; title?: string }
  | { type: "permission_resolved"; id: string; allow: boolean }
  | { type: "usage"; inputTokens: number; outputTokens: number; cacheReadTokens: number; costUsd: number; contextTokens?: number }
  | { type: "status"; busy: boolean; label?: string }
  | { type: "turn_end"; ok: boolean; durationMs?: number; message?: string }
  | { type: "error"; message: string; fatal?: boolean };

export interface SeqEvent {
  seq: number;
  at: number;
  ev: AgentEvent;
}

/** Frames the server sends over the agent WebSocket. */
export type ServerFrame =
  | { t: "state"; agent: AgentKind; id: string; agentSessionId?: string; cwd: string; busy: boolean; config: AgentConfig; lastSeq: number }
  | ({ t: "ev" } & SeqEvent)
  | { t: "error"; message: string };

/** Frames the client sends over the agent WebSocket. */
export type ClientFrame =
  | { t: "prompt"; text: string; uuid?: string }
  | { t: "permission"; id: string; allow: boolean; message?: string }
  | { t: "interrupt" }
  | { t: "config"; config: Partial<AgentConfig> }
  | { t: "ping" };

export const APPROVAL_MODES: readonly ApprovalMode[] = ["ask", "edits", "all", "plan"];
export const EFFORTS: readonly Effort[] = ["low", "medium", "high", "xhigh", "max"];

export function parseConfig(raw: Partial<Record<keyof AgentConfig, unknown>>, base: AgentConfig): AgentConfig {
  const out: AgentConfig = { ...base };
  if (typeof raw.model === "string") out.model = raw.model.trim() || undefined;
  if (typeof raw.mode === "string" && (APPROVAL_MODES as readonly string[]).includes(raw.mode)) out.mode = raw.mode as ApprovalMode;
  if (typeof raw.effort === "string" && (EFFORTS as readonly string[]).includes(raw.effort)) out.effort = raw.effort as Effort;
  if (typeof raw.thinking === "boolean") out.thinking = raw.thinking;
  return out;
}

/** Shorten tool output so one huge `cat` cannot flood the phone. */
export function clip(s: string, max = 16_000): string {
  return s.length > max ? s.slice(0, max) + `\n… ${s.length - max} more characters` : s;
}

export function toText(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map((x) => (typeof x === "object" && x && "text" in x ? String((x as any).text) : toText(x))).join("");
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
