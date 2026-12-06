/**
 * Claude Code runner: one long-lived `claude -p` process per conversation speaking the stream-json
 * control protocol (the same flags the VS Code extension uses). Permission prompts arrive as
 * `control_request {subtype:"can_use_tool"}` and are answered from the phone.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { childPath, findBin } from "./bins.js";
import { AgentSession } from "./session.js";
import { clip, toText, type AgentConfig, type ApprovalMode } from "./types.js";

export const CLAUDE_BASE_ARGS = [
  "-p",
  "--output-format",
  "stream-json",
  "--verbose",
  "--input-format",
  "stream-json",
  "--permission-prompt-tool",
  "stdio",
  "--include-partial-messages",
  "--replay-user-messages",
  "--setting-sources=user,project,local",
  "--thinking-display",
  "summarized",
];

/** "all" means auto-approve inside Claude's own guardrails; we never pass bypassPermissions. */
export function claudePermissionMode(mode: ApprovalMode): string {
  switch (mode) {
    case "ask":
      return "default";
    case "edits":
      return "acceptEdits";
    case "all":
      return "auto";
    case "plan":
      return "plan";
  }
}

/** True when Claude Code already has a transcript for this id (then we --resume instead of --session-id). */
export function claudeTranscriptExists(id: string, home = process.env.HOME || homedir()): boolean {
  const root = join(home, ".claude", "projects");
  try {
    return readdirSync(root).some((d) => existsSync(join(root, d, `${id}.jsonl`)));
  } catch {
    return false;
  }
}

export function claudeArgs(cfg: AgentConfig, sessionId: string, resume: boolean, forkFrom?: string): string[] {
  const args = [...CLAUDE_BASE_ARGS];
  if (cfg.model) args.push("--model", cfg.model);
  args.push("--permission-mode", claudePermissionMode(cfg.mode));
  if (cfg.effort) args.push("--effort", cfg.effort);
  if (!cfg.thinking) args.push("--thinking", "disabled");
  else args.push("--max-thinking-tokens", "31999");
  if (forkFrom && !resume) args.push(`--resume=${forkFrom}`, "--fork-session", `--session-id=${sessionId}`);
  else args.push(resume ? `--resume=${sessionId}` : `--session-id=${sessionId}`);
  return args;
}

interface Pending {
  requestId: string;
  tool: string;
  input: Record<string, unknown>;
}

export class ClaudeSession extends AgentSession {
  private proc?: ChildProcessWithoutNullStreams;
  private pending = new Map<string, Pending>();
  private toolNames = new Map<string, string>();
  private queue: string[] = [];
  private started = false;
  private resumeNext: boolean;
  private forkFrom?: string;
  private stderrTail = "";
  private turnStart = 0;
  private reqN = 0;

  constructor(
    cwd: string,
    config: AgentConfig,
    private env: NodeJS.ProcessEnv,
    opts: { id?: string; resumeId?: string; forkFrom?: string } = {},
  ) {
    super("claude", cwd, config, opts.id);
    this.forkFrom = opts.resumeId ? undefined : opts.forkFrom;
    this.agentSessionId = opts.resumeId ?? randomUUID();
    this.resumeNext = !!opts.resumeId || claudeTranscriptExists(this.agentSessionId, env.HOME);
  }

  static bin(env: NodeJS.ProcessEnv = process.env) {
    return findBin(["claude"], env.CLAUDE_BIN, env);
  }

  private ensureProc(): boolean {
    if (this.proc) return true;
    const bin = ClaudeSession.bin(this.env);
    if (!bin) {
      this.emit({ type: "error", message: "Claude Code is not installed on this device. Install it from Where agents run.", fatal: true });
      return false;
    }
    const id = this.agentSessionId!;
    const args = claudeArgs(this.config, id, this.resumeNext, this.forkFrom);
    const proc = spawn(bin, args, {
      cwd: this.cwd,
      env: { ...this.env, PATH: childPath(this.env), CLAUDE_CODE_ENTRYPOINT: "sdk-ts", FORCE_COLOR: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    this.started = false;
    this.resumeNext = true; // every later spawn continues the same transcript
    this.forkFrom = undefined;
    this.stderrTail = "";
    proc.stderr.on("data", (d) => (this.stderrTail = (this.stderrTail + String(d)).slice(-2000)));
    const rl = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onLine(line));
    proc.on("error", (e) => this.emit({ type: "error", message: `Could not start Claude Code: ${e.message}`, fatal: true }));
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      this.denyAllPending();
      if (this.busy) {
        const why = this.stderrTail.trim().split("\n").slice(-3).join(" ").slice(0, 400);
        this.emit({ type: "turn_end", ok: false, message: why || `Claude Code stopped (${signal ?? code})` });
      }
    });
    this.write({ type: "control_request", request_id: `mx_${++this.reqN}`, request: { subtype: "initialize" } });
    return true;
  }

  private write(obj: unknown) {
    if (!this.proc?.stdin.writable) return false;
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
    return true;
  }

  prompt(text: string, uuid: string): void {
    if (!this.ensureProc()) return;
    this.turnStart = Date.now();
    this.emit({ type: "status", busy: true, label: "Thinking" });
    const line = { type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, uuid };
    if (!this.started) this.queue.push(JSON.stringify(line));
    else this.write(line);
    // The init message can be slow when MCP servers start; queue until then, but never forever.
    if (!this.started) setTimeout(() => this.flush(), 1500);
  }

  private flush() {
    if (!this.proc) return;
    this.started = true;
    for (const l of this.queue.splice(0)) this.proc.stdin.write(l + "\n");
  }

  respond(permissionId: string, allow: boolean, message?: string, answers?: Record<string, string>): boolean {
    const p = this.pending.get(permissionId);
    if (!p) return false;
    this.pending.delete(permissionId);
    const updatedInput = answers ? { ...p.input, answers } : p.input;
    const response = allow ? { behavior: "allow", updatedInput } : { behavior: "deny", message: message || "The user declined this action." };
    this.write({ type: "control_response", response: { subtype: "success", request_id: p.requestId, response } });
    this.emit({ type: "permission_resolved", id: permissionId, allow });
    return true;
  }

  interrupt(): void {
    if (!this.proc || !this.busy) return;
    this.write({ type: "control_request", request_id: `mx_${++this.reqN}`, request: { subtype: "interrupt" } });
  }

  protected onConfig(): void {
    // Model, approvals and effort are process flags: restart between turns, resuming the transcript.
    if (this.proc && !this.busy) this.stopProc();
  }

  private stopProc() {
    const p = this.proc;
    this.proc = undefined;
    if (!p) return;
    p.stdin.end();
    const t = setTimeout(() => p.kill("SIGKILL"), 3000);
    p.once("exit", () => clearTimeout(t));
    p.kill("SIGTERM");
  }

  private denyAllPending() {
    for (const id of [...this.pending.keys()]) this.emit({ type: "permission_resolved", id, allow: false });
    this.pending.clear();
  }

  protected async shutdown(): Promise<void> {
    this.stopProc();
  }

  /** Parse one stream-json line. Exposed for tests. */
  onLine(line: string): void {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    switch (m.type) {
      case "control_response":
        return;
      case "control_request":
        return this.onControl(m);
      case "system":
        if (m.subtype === "init") {
          this.flush();
          this.emit({ type: "session", agentSessionId: m.session_id ?? this.agentSessionId, model: m.model, cwd: m.cwd ?? this.cwd, tools: m.tools });
        } else if (m.subtype === "status" && m.status === "compacting") this.emit({ type: "status", busy: true, label: "Compacting the conversation" });
        return;
      case "stream_event": {
        const e = m.event ?? {};
        if (m.parent_tool_use_id) return; // sub-agent chatter stays inside its tool card
        if (e.type === "content_block_delta") {
          if (e.delta?.type === "text_delta" && e.delta.text) this.emit({ type: "text", text: e.delta.text });
          else if (e.delta?.type === "thinking_delta" && e.delta.thinking) this.emit({ type: "reasoning", text: e.delta.thinking });
        } else if (e.type === "content_block_start" && e.content_block?.type === "tool_use") {
          this.emit({ type: "status", busy: true, label: toolLabel(e.content_block.name) });
        }
        return;
      }
      case "assistant": {
        if (m.parent_tool_use_id) return;
        for (const c of m.message?.content ?? []) {
          if (c.type === "tool_use") {
            this.toolNames.set(c.id, c.name);
            this.emit({ type: "tool", id: c.id, name: c.name, input: c.input, title: toolTitle(c.name, c.input) });
          }
        }
        return;
      }
      case "user": {
        if (m.isReplay) {
          const text = toText((m.message?.content ?? []).filter((c: any) => c.type === "text"));
          if (text) this.emit({ type: "user", text, uuid: m.uuid ?? "" });
          return;
        }
        if (m.parent_tool_use_id) return;
        for (const c of Array.isArray(m.message?.content) ? m.message.content : []) {
          if (c.type === "tool_result") this.emit({ type: "tool_result", id: c.tool_use_id, output: clip(toText(c.content)), error: !!c.is_error });
        }
        this.emit({ type: "status", busy: true, label: "Thinking" });
        return;
      }
      case "result": {
        const u = m.usage ?? {};
        this.emit({
          type: "usage",
          inputTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
          outputTokens: u.output_tokens ?? 0,
          cacheReadTokens: u.cache_read_input_tokens ?? 0,
          costUsd: typeof m.total_cost_usd === "number" ? m.total_cost_usd : 0,
          contextTokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
        });
        const interrupted = m.subtype === "error_during_execution" || /interrupt/i.test(String(m.result ?? ""));
        this.emit({
          type: "turn_end",
          ok: !m.is_error,
          durationMs: m.duration_ms ?? Date.now() - this.turnStart,
          message: m.is_error ? (interrupted ? "Stopped" : String(m.result ?? m.subtype ?? "Claude Code reported an error").slice(0, 400)) : undefined,
        });
        return;
      }
    }
  }

  private onControl(m: any) {
    const req = m.request ?? {};
    if (req.subtype !== "can_use_tool") {
      // Unknown host requests (hooks, MCP) get an empty success so Claude never stalls.
      this.write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
      return;
    }
    const id = String(req.tool_use_id ?? m.request_id);
    const input = (req.input ?? {}) as Record<string, unknown>;
    this.pending.set(id, { requestId: m.request_id, tool: req.tool_name, input });
    this.emit({ type: "permission", id, tool: req.tool_name, input, title: toolTitle(req.tool_name, input) });
    this.emit({ type: "status", busy: true, label: req.tool_name === "AskUserQuestion" ? "Waiting for your answer" : "Waiting for your approval" });
  }
}

export function toolLabel(name: string): string {
  const n = name.toLowerCase();
  if (n === "bash") return "Running a command";
  if (n === "read") return "Reading files";
  if (n === "edit" || n === "write" || n === "multiedit" || n === "notebookedit") return "Editing files";
  if (n === "grep" || n === "glob") return "Searching the code";
  if (n === "websearch") return "Searching the web";
  if (n === "webfetch") return "Reading a page";
  if (n === "task") return "Working with a helper";
  if (n === "todowrite") return "Updating the plan";
  return `Using ${name}`;
}

export function toolTitle(name: string, input: any): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  const s = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.description;
  return typeof s === "string" ? s.slice(0, 200) : undefined;
}
