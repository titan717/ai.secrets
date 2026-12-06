/**
 * Cursor runner (Cursor CLI, `cursor-agent` / `agent`, now shipped as part of Grok Build).
 * Headless print mode runs one process per turn and resumes the chat with `--resume <session_id>`.
 * Print mode has no interactive approvals: "Ask first" and "Allow edits" keep Cursor's own
 * allow/deny config in charge, "Allow all" adds --force, "Plan" uses --mode plan.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { childPath, findBin } from "./bins.js";
import { AgentSession } from "./session.js";
import { clip, toText, type AgentConfig } from "./types.js";

export function cursorArgs(cfg: AgentConfig, cwd: string, prompt: string, resume?: string): string[] {
  const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", "--workspace", cwd];
  if (cfg.mode === "all") args.push("--force");
  if (cfg.mode === "plan") args.push("--mode", "plan");
  if (cfg.model) args.push("--model", cfg.model);
  if (resume) args.push("--resume", resume);
  args.push(prompt);
  return args;
}

/** `{ shellToolCall: { args, result } }` -> ["Shell", {args,result}] */
export function cursorTool(tc: any): { name: string; args: any; result: any } {
  if (!tc || typeof tc !== "object") return { name: "Tool", args: undefined, result: undefined };
  if (tc.function) return { name: String(tc.function.name ?? "Tool"), args: safeJson(tc.function.arguments), result: tc.function.result };
  const key = Object.keys(tc).find((k) => k.endsWith("ToolCall")) ?? Object.keys(tc)[0] ?? "tool";
  const v = tc[key] ?? {};
  const base = key.replace(/ToolCall$/, "");
  const name = { shell: "Bash", read: "Read", write: "Write", edit: "Edit", grep: "Grep", glob: "Glob", ls: "LS", delete: "Delete", todo: "TodoWrite", updateTodos: "TodoWrite" }[base] ?? base.charAt(0).toUpperCase() + base.slice(1);
  return { name, args: v.args, result: v.result };
}

function safeJson(s: unknown) {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export class CursorSession extends AgentSession {
  private proc?: ChildProcessWithoutNullStreams;
  private sawDelta = false;
  private stderrTail = "";
  private turnStart = 0;
  private interrupted = false;

  constructor(
    cwd: string,
    config: AgentConfig,
    private env: NodeJS.ProcessEnv,
    opts: { id?: string; resumeId?: string } = {},
  ) {
    super("cursor", cwd, config, opts.id);
    this.agentSessionId = opts.resumeId;
  }

  private queued?: { text: string; uuid: string };

  static bin(env: NodeJS.ProcessEnv = process.env) {
    return findBin(["cursor-agent", "agent"], env.CURSOR_AGENT_BIN, env);
  }

  prompt(text: string, uuid: string): void {
    if (this.proc) {
      if (this.busy) {
        this.emit({ type: "error", message: "Cursor is still working on the last message." });
        return;
      }
      // The turn has ended but the CLI is still shutting down: run this prompt as soon as it exits.
      this.queued = { text, uuid };
      return;
    }
    const bin = CursorSession.bin(this.env);
    this.emit({ type: "user", text, uuid });
    if (!bin) {
      this.emit({ type: "turn_end", ok: false, message: "Cursor CLI is not installed on this device. Install it from Where agents run." });
      return;
    }
    this.turnStart = Date.now();
    this.sawDelta = false;
    this.interrupted = false;
    this.stderrTail = "";
    this.emit({ type: "status", busy: true, label: "Thinking" });
    const proc = spawn(bin, cursorArgs(this.config, this.cwd, text, this.agentSessionId), {
      cwd: this.cwd,
      env: { ...this.env, PATH: childPath(this.env), NO_COLOR: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;
    proc.stdin.end();
    proc.stderr.on("data", (d) => (this.stderrTail = (this.stderrTail + String(d)).slice(-2000)));
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => this.onLine(l));
    proc.on("error", (e) => this.emit({ type: "error", message: `Could not start Cursor: ${e.message}` }));
    proc.on("close", (code) => {
      if (this.proc === proc) this.proc = undefined;
      const next = this.queued;
      this.queued = undefined;
      if (next) setImmediate(() => this.prompt(next.text, next.uuid));
      if (this.busy) {
        const msg = this.interrupted ? "Stopped" : this.stderrTail.trim().split("\n").slice(-2).join(" ").slice(0, 400) || `Cursor exited with code ${code}`;
        this.emit({ type: "turn_end", ok: false, durationMs: Date.now() - this.turnStart, message: msg });
      }
    });
  }

  respond(): boolean {
    return false; // print mode never asks; approvals come from --force / Cursor's permission config
  }

  interrupt(): void {
    if (!this.proc) return;
    this.interrupted = true;
    this.proc.kill("SIGINT");
    const p = this.proc;
    setTimeout(() => p.exitCode === null && p.kill("SIGKILL"), 4000).unref();
  }

  protected async shutdown(): Promise<void> {
    this.proc?.kill("SIGTERM");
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
      case "system":
        if (m.subtype === "init" && m.session_id) this.emit({ type: "session", agentSessionId: m.session_id, model: m.model, cwd: m.cwd ?? this.cwd });
        return;
      case "assistant": {
        const text = toText((m.message?.content ?? []).filter((c: any) => c.type === "text" || typeof c.text === "string"));
        if (!text) return;
        // With --stream-partial-output, deltas carry timestamp_ms; the aggregated copy that follows does not.
        const isDelta = m.timestamp_ms !== undefined && !m.model_call_id;
        if (isDelta) {
          this.sawDelta = true;
          this.emit({ type: "text", text });
        } else if (!this.sawDelta) this.emit({ type: "text", text });
        return;
      }
      case "thinking":
        if (m.subtype === "delta" && m.text) this.emit({ type: "reasoning", text: m.text });
        return;
      case "tool_call": {
        const t = cursorTool(m.tool_call);
        const id = String(m.call_id ?? "");
        if (m.subtype === "started") {
          this.sawDelta = false;
          this.emit({ type: "status", busy: true, label: t.name === "Bash" ? "Running a command" : t.name === "Read" ? "Reading files" : `Using ${t.name}` });
          const a = t.args ?? {};
          this.emit({ type: "tool", id, name: t.name, input: a, title: String(a.command ?? a.path ?? a.pattern ?? a.query ?? "").slice(0, 200) || undefined });
        } else if (m.subtype === "completed") {
          const r = t.result ?? {};
          const ok = r.success ?? r;
          const err = r.error ?? r.failure;
          const out = err ? toText(err.message ?? err) : toText(ok?.stdout ?? ok?.content ?? ok?.output ?? (ok?.path ? `${ok.path} (${ok.linesCreated ?? ok.linesAdded ?? 0} lines)` : ok));
          this.emit({ type: "tool_result", id, output: clip(out), error: !!err || (typeof ok?.exitCode === "number" && ok.exitCode !== 0) });
          this.emit({ type: "status", busy: true, label: "Thinking" });
        }
        return;
      }
      case "result": {
        if (m.session_id) this.agentSessionId = m.session_id;
        const u = m.usage ?? {};
        if (u.inputTokens !== undefined || u.input_tokens !== undefined)
          this.emit({
            type: "usage",
            inputTokens: u.inputTokens ?? u.input_tokens ?? 0,
            outputTokens: u.outputTokens ?? u.output_tokens ?? 0,
            cacheReadTokens: u.cacheReadTokens ?? u.cache_read_input_tokens ?? 0,
            costUsd: 0,
          });
        this.emit({ type: "turn_end", ok: !m.is_error && m.subtype !== "error", durationMs: m.duration_ms ?? Date.now() - this.turnStart, message: m.is_error ? String(m.result ?? "Cursor reported an error").slice(0, 400) : undefined });
        return;
      }
      case "error":
        this.emit({ type: "error", message: String(m.message ?? m.error ?? "Cursor error").slice(0, 400) });
        return;
    }
  }
}
