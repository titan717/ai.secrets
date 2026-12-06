/**
 * Codex runner over `codex app-server` (JSON-RPC on stdio, the protocol the Codex IDE extension uses).
 * Unlike `codex exec`, the app server asks before running commands or editing files, so approvals
 * work from the phone. Sandbox is always read-only or workspace-write, never danger-full-access.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { childPath, findBin } from "./bins.js";
import { AgentSession } from "./session.js";
import { clip, toText, type AgentConfig, type ApprovalMode } from "./types.js";

export function codexPolicy(mode: ApprovalMode): { approvalPolicy: string; sandbox: string } {
  switch (mode) {
    case "ask":
      return { approvalPolicy: "untrusted", sandbox: "workspace-write" };
    case "edits":
      return { approvalPolicy: "on-request", sandbox: "workspace-write" };
    case "all":
      return { approvalPolicy: "never", sandbox: "workspace-write" };
    case "plan":
      return { approvalPolicy: "on-request", sandbox: "read-only" };
  }
}

const CODEX_EFFORT: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

interface Pending {
  rpcId: number | string;
  method: string;
  questions?: Array<{ id: string; question: string }>;
}

export class CodexSession extends AgentSession {
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private waiters = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private pending = new Map<string, Pending>();
  private ready?: Promise<void>;
  private threadId?: string;
  private turnId?: string;
  private turnStart = 0;
  private forkFrom?: string;
  private stderrTail = "";

  constructor(
    cwd: string,
    config: AgentConfig,
    private env: NodeJS.ProcessEnv,
    opts: { id?: string; resumeId?: string; forkFrom?: string } = {},
  ) {
    super("codex", cwd, config, opts.id);
    this.agentSessionId = opts.resumeId;
    this.forkFrom = opts.resumeId ? undefined : opts.forkFrom;
  }

  static bin(env: NodeJS.ProcessEnv = process.env) {
    return findBin(["codex"], env.CODEX_BIN, env);
  }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const bin = CodexSession.bin(this.env);
    if (!bin) return Promise.reject(new Error("Codex is not installed on this device. Install it from Where agents run."));
    const proc = spawn(bin, ["app-server"], { cwd: this.cwd, env: { ...this.env, PATH: childPath(this.env), NO_COLOR: "1" }, stdio: ["pipe", "pipe", "pipe"] });
    this.proc = proc;
    this.stderrTail = "";
    proc.stderr.on("data", (d) => (this.stderrTail = (this.stderrTail + String(d)).slice(-2000)));
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (l) => this.onLine(l));
    proc.on("exit", (code, signal) => {
      if (this.proc !== proc) return;
      this.proc = undefined;
      this.ready = undefined;
      this.threadId = undefined;
      for (const w of this.waiters.values()) w.reject(new Error("Codex stopped"));
      this.waiters.clear();
      for (const id of this.pending.keys()) this.emit({ type: "permission_resolved", id, allow: false });
      this.pending.clear();
      if (this.busy) this.emit({ type: "turn_end", ok: false, message: lastError(this.stderrTail) || `Codex stopped (${signal ?? code})` });
    });
    proc.on("error", (e) => this.emit({ type: "error", message: `Could not start Codex: ${e.message}`, fatal: true }));
    this.ready = (async () => {
      await this.call("initialize", { clientInfo: { name: "secrets_ai_bridge", title: "Mercury", version: "0.3.0" }, capabilities: null });
      this.notify("initialized");
      const policy = codexPolicy(this.config.mode);
      const common = { cwd: this.cwd, model: this.config.model ?? null, ...policy };
      const r = this.agentSessionId
        ? await this.call("thread/resume", { threadId: this.agentSessionId, ...common })
        : this.forkFrom
          ? await this.call("thread/fork", { threadId: this.forkFrom, ...common })
          : await this.call("thread/start", common);
      this.forkFrom = undefined;
      this.threadId = r.thread.id;
      this.emit({ type: "session", agentSessionId: r.thread.id, model: r.model, cwd: r.cwd ?? this.cwd });
    })();
    this.ready.catch(() => {
      this.ready = undefined;
    });
    return this.ready;
  }

  private send(obj: unknown) {
    if (this.proc?.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }
  private notify(method: string, params?: unknown) {
    this.send(params === undefined ? { method } : { method, params });
  }
  private call(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.waiters.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  prompt(text: string, uuid: string): void {
    this.turnStart = Date.now();
    this.emit({ type: "user", text, uuid });
    this.emit({ type: "status", busy: true, label: "Thinking" });
    void (async () => {
      try {
        await this.start();
        const policy = codexPolicy(this.config.mode);
        const r = await this.call("turn/start", {
          threadId: this.threadId,
          input: [{ type: "text", text, text_elements: [] }],
          approvalPolicy: policy.approvalPolicy,
          model: this.config.model ?? null,
          effort: this.config.effort ? CODEX_EFFORT[this.config.effort] : null,
          summary: this.config.thinking ? "auto" : "none",
        });
        this.turnId = r?.turn?.id;
      } catch (e) {
        this.emit({ type: "turn_end", ok: false, message: (e as Error).message });
      }
    })();
  }

  respond(permissionId: string, allow: boolean, _message?: string, answers?: Record<string, string>): boolean {
    const p = this.pending.get(permissionId);
    if (!p) return false;
    this.pending.delete(permissionId);
    if (p.method === "item/tool/requestUserInput") {
      const out: Record<string, { answers: string[] }> = {};
      for (const q of p.questions ?? []) {
        const a = answers?.[q.question] ?? answers?.[q.id];
        if (allow && a) out[q.id] = { answers: a.split(", ").filter(Boolean) };
      }
      this.send({ id: p.rpcId, result: { answers: out } });
    } else {
      this.send({ id: p.rpcId, result: { decision: allow ? "accept" : "decline" } });
    }
    this.emit({ type: "permission_resolved", id: permissionId, allow });
    return true;
  }

  interrupt(): void {
    if (this.threadId && this.turnId && this.busy) this.call("turn/interrupt", { threadId: this.threadId, turnId: this.turnId }).catch(() => {});
  }

  protected onConfig(): void {
    // Sandbox is a thread setting: restart idle so the next turn resumes the thread with the new policy.
    if (this.proc && !this.busy) this.stop();
  }

  private stop() {
    const p = this.proc;
    this.proc = undefined;
    this.ready = undefined;
    this.threadId = undefined;
    if (p) {
      p.stdin.end();
      p.kill("SIGTERM");
      setTimeout(() => p.exitCode === null && p.kill("SIGKILL"), 3000).unref();
    }
  }

  protected async shutdown(): Promise<void> {
    this.stop();
  }

  /** Handle one JSON-RPC line from app-server. Exposed for tests. */
  onLine(line: string): void {
    let m: any;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id !== undefined && !m.method) {
      const w = this.waiters.get(m.id);
      if (!w) return;
      this.waiters.delete(m.id);
      if (m.error) w.reject(new Error(m.error.message ?? "Codex error"));
      else w.resolve(m.result);
      return;
    }
    if (m.id !== undefined && m.method) return this.onServerRequest(m);
    const p = m.params ?? {};
    switch (m.method) {
      case "turn/started":
        this.turnId = p.turn?.id ?? this.turnId;
        return;
      case "item/agentMessage/delta":
        if (p.delta) this.emit({ type: "text", text: p.delta });
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        if (p.delta) this.emit({ type: "reasoning", text: p.delta });
        return;
      case "item/started":
        return this.onItem(p.item, false);
      case "item/completed":
        return this.onItem(p.item, true);
      case "thread/tokenUsage/updated": {
        const last = p.tokenUsage?.last ?? {};
        this.emit({
          type: "usage",
          inputTokens: (last.inputTokens ?? 0) - (last.cachedInputTokens ?? 0),
          outputTokens: last.outputTokens ?? 0,
          cacheReadTokens: last.cachedInputTokens ?? 0,
          costUsd: 0,
          contextTokens: p.tokenUsage?.total?.inputTokens,
        });
        return;
      }
      case "turn/completed": {
        const t = p.turn ?? {};
        this.turnId = undefined;
        this.emit({
          type: "turn_end",
          ok: t.status === "completed",
          durationMs: t.durationMs ?? Date.now() - this.turnStart,
          message: t.status === "interrupted" ? "Stopped" : t.status === "failed" ? (t.error?.message ?? "Codex could not finish this turn") : undefined,
        });
        return;
      }
      case "error":
        if (p.error?.message) this.emit({ type: "error", message: p.error.message });
        return;
    }
  }

  private onItem(item: any, done: boolean) {
    if (!item) return;
    switch (item.type) {
      case "commandExecution":
        if (!done) {
          this.emit({ type: "status", busy: true, label: "Running a command" });
          this.emit({ type: "tool", id: item.id, name: "Bash", input: { command: item.command, cwd: item.cwd }, title: item.command });
        } else this.emit({ type: "tool_result", id: item.id, output: clip(item.aggregatedOutput ?? ""), error: item.exitCode != null && item.exitCode !== 0 });
        return;
      case "fileChange":
        if (!done) {
          this.emit({ type: "status", busy: true, label: "Editing files" });
          this.emit({ type: "tool", id: item.id, name: "Edit", input: { changes: item.changes }, title: (item.changes ?? []).map((c: any) => c.path).join(", ") });
        } else this.emit({ type: "tool_result", id: item.id, output: clip((item.changes ?? []).map((c: any) => `${c.path}\n${c.diff ?? ""}`).join("\n")), error: item.status === "failed" });
        return;
      case "mcpToolCall":
        if (!done) this.emit({ type: "tool", id: item.id, name: `${item.server}.${item.tool}`, input: item.arguments });
        else this.emit({ type: "tool_result", id: item.id, output: clip(toText(item.error?.message ?? item.result?.content ?? item.result)), error: !!item.error });
        return;
      case "webSearch":
        if (!done) this.emit({ type: "tool", id: item.id, name: "WebSearch", input: { query: item.query }, title: item.query });
        else this.emit({ type: "tool_result", id: item.id, output: item.query ?? "" });
        return;
      case "plan":
        if (done && item.text) this.emit({ type: "tool_result", id: item.id, output: item.text });
        return;
    }
  }

  private onServerRequest(m: any) {
    const p = m.params ?? {};
    const id = String(p.approvalId ?? p.itemId ?? m.id);
    switch (m.method) {
      case "item/commandExecution/requestApproval":
        this.pending.set(id, { rpcId: m.id, method: m.method });
        this.emit({ type: "permission", id, tool: "Bash", input: { command: p.command, cwd: p.cwd, reason: p.reason }, title: p.command ?? p.reason });
        break;
      case "item/fileChange/requestApproval":
        this.pending.set(id, { rpcId: m.id, method: m.method });
        this.emit({ type: "permission", id, tool: "Edit", input: { reason: p.reason, grantRoot: p.grantRoot }, title: p.reason ?? "Edit files" });
        break;
      case "item/tool/requestUserInput": {
        const qs = (p.questions ?? []) as any[];
        this.pending.set(id, { rpcId: m.id, method: m.method, questions: qs.map((q) => ({ id: q.id, question: q.question })) });
        this.emit({
          type: "permission",
          id,
          tool: "AskUserQuestion",
          input: { questions: qs.map((q) => ({ question: q.question, header: q.header, options: q.options ?? [], multiSelect: false })) },
        });
        break;
      }
      default:
        // Permission-profile grants and MCP elicitations are declined; the phone has no safe UI for them yet.
        this.send({ id: m.id, error: { code: -32601, message: `${m.method} is not supported by this bridge` } });
        return;
    }
    this.emit({ type: "status", busy: true, label: m.method === "item/tool/requestUserInput" ? "Waiting for your answer" : "Waiting for your approval" });
  }
}

function lastError(s: string): string {
  return s
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((l) => /error/i.test(l))
    .slice(-1)[0]
    ?.slice(0, 300) ?? "";
}
