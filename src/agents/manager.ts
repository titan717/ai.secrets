import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { configDir } from "../core/paths.js";
import { readJsonFile, writePrivateJson } from "../core/secure-file.js";
import { ClaudeSession } from "./claude.js";
import { CodexSession } from "./codex.js";
import { CursorSession } from "./cursor.js";
import type { AgentSession } from "./session.js";
import { parseConfig, type AgentConfig, type AgentKind } from "./types.js";

export const AGENT_KINDS: readonly AgentKind[] = ["claude", "cursor", "codex"];

export interface AgentSessionRecord {
  id: string;
  kind: AgentKind;
  cwd: string;
  title: string;
  agentSessionId?: string;
  config: AgentConfig;
  createdAt: number;
  updatedAt: number;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

const DEFAULT_CONFIG: AgentConfig = { mode: "ask", thinking: true };
const IDLE_MS = 15 * 60 * 1000;

/** Expand ~ and resolve against the bridge workspace; the directory must exist. */
export function resolveCwd(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const home = process.env.HOME || homedir();
  const p = raw === "~" ? home : raw.startsWith("~/") ? join(home, raw.slice(2)) : raw;
  const abs = isAbsolute(p) ? p : resolve(fallback, p);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`folder not found: ${raw}`);
  return abs;
}

/** Owns live CLI sessions plus a persisted index so chats survive a bridge restart (they resume). */
export class AgentManager {
  private live = new Map<string, AgentSession>();
  private index = new Map<string, AgentSessionRecord>();
  private file: string;
  private timer: NodeJS.Timeout;
  private saveTimer?: NodeJS.Timeout;

  constructor(
    private env: NodeJS.ProcessEnv,
    readonly workspace: string,
    private factory: (kind: AgentKind, cwd: string, cfg: AgentConfig, id: string, resumeId?: string, forkFrom?: string) => AgentSession = defaultFactory(env),
  ) {
    this.file = join(configDir(env), "agent-sessions.json");
    for (const r of readJsonFile<{ sessions?: AgentSessionRecord[] }>(this.file, {}).sessions ?? []) if (r?.id && AGENT_KINDS.includes(r.kind)) this.index.set(r.id, r);
    this.timer = setInterval(() => this.reap(), 60_000);
    this.timer.unref();
  }

  list(kind?: AgentKind): AgentSessionRecord[] {
    return [...this.index.values()].filter((r) => !kind || r.kind === kind).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  record(id: string) {
    return this.index.get(id);
  }

  isBusy(id: string) {
    return !!this.live.get(id)?.busy;
  }

  /** Get the live session for `id`, starting (or resuming) one when needed. */
  open(kind: AgentKind, id: string, cwdRaw: string | undefined, cfgRaw: Partial<Record<keyof AgentConfig, unknown>>, forkOf?: string): AgentSession {
    const cur = this.live.get(id);
    if (cur && !cur.isClosed) {
      if (cur.kind !== kind) throw new Error(`session ${id} belongs to ${cur.kind}`);
      return cur;
    }
    const rec = this.index.get(id);
    if (rec && rec.kind !== kind) throw new Error(`session ${id} belongs to ${rec.kind}`);
    // A fork starts from another chat's transcript (same agent), then goes its own way.
    const src = !rec && forkOf ? this.index.get(forkOf) : undefined;
    if (src && src.kind !== kind) throw new Error(`cannot fork a ${src.kind} chat into ${kind}`);
    if (src && kind === "cursor") throw new Error("Cursor chats can't be forked yet");
    const cwd = rec?.cwd ?? src?.cwd ?? resolveCwd(cwdRaw, this.workspace);
    const cfg = parseConfig(cfgRaw, rec?.config ?? src?.config ?? DEFAULT_CONFIG);
    const s = this.factory(kind, cwd, cfg, id, rec?.agentSessionId, src?.agentSessionId);
    this.live.set(id, s);
    const now = Date.now();
    const r: AgentSessionRecord = rec ?? { id, kind, cwd, title: "New chat", config: cfg, createdAt: now, updatedAt: now, usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
    r.config = cfg;
    this.index.set(id, r);
    s.subscribe((e) => {
      const ev = e.ev;
      if (ev.type === "session") r.agentSessionId = ev.agentSessionId;
      else if (ev.type === "user" && r.title === "New chat") r.title = ev.text.replace(/\s+/g, " ").trim().slice(0, 80) || "New chat";
      else if (ev.type === "usage") {
        r.usage.inputTokens += ev.inputTokens;
        r.usage.outputTokens += ev.outputTokens;
        r.usage.costUsd += ev.costUsd;
      } else if (ev.type !== "turn_end") return;
      r.updatedAt = Date.now();
      this.scheduleSave();
    });
    this.scheduleSave();
    return s;
  }

  configure(id: string, cfgRaw: Partial<Record<keyof AgentConfig, unknown>>): AgentConfig | undefined {
    const s = this.live.get(id);
    const r = this.index.get(id);
    if (!r) return undefined;
    const cfg = parseConfig(cfgRaw, r.config);
    r.config = cfg;
    s?.configure(cfg);
    this.scheduleSave();
    return cfg;
  }

  async remove(id: string): Promise<boolean> {
    const s = this.live.get(id);
    this.live.delete(id);
    await s?.close();
    const ok = this.index.delete(id);
    this.scheduleSave();
    return ok || !!s;
  }

  rename(id: string, title: string): boolean {
    const r = this.index.get(id);
    if (!r) return false;
    r.title = title.slice(0, 120);
    this.scheduleSave();
    return true;
  }

  /** Stop CLI processes nobody is watching after 15 idle minutes; the chat resumes on the next message. */
  reap(now = Date.now()) {
    for (const [id, s] of this.live) {
      if (!s.busy && s.watchers === 0 && now - s.lastActive > IDLE_MS) {
        this.live.delete(id);
        void s.close();
      }
    }
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flush();
    }, 250);
    this.saveTimer.unref();
  }

  flush() {
    writePrivateJson(this.file, { version: 1, sessions: this.list().slice(0, 500) });
  }

  async close() {
    clearInterval(this.timer);
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      this.flush();
    }
    await Promise.all([...this.live.values()].map((s) => s.close()));
    this.live.clear();
  }
}

function defaultFactory(env: NodeJS.ProcessEnv) {
  return (kind: AgentKind, cwd: string, cfg: AgentConfig, id: string, resumeId?: string, forkFrom?: string): AgentSession => {
    if (kind === "claude") return new ClaudeSession(cwd, cfg, env, { id, resumeId, forkFrom });
    if (kind === "cursor") return new CursorSession(cwd, cfg, env, { id, resumeId });
    return new CodexSession(cwd, cfg, env, { id, resumeId, forkFrom });
  };
}
