import { randomUUID } from "node:crypto";
import type { AgentConfig, AgentEvent, AgentKind, SeqEvent } from "./types.js";

const MAX_EVENTS = 4000;

/**
 * Shared state for one agent conversation: an ordered, replayable event log plus subscribers.
 * A phone that drops off the network reconnects with `since=<lastSeq>` and misses nothing.
 */
export abstract class AgentSession {
  readonly id: string;
  agentSessionId?: string;
  busy = false;
  lastActive = Date.now();
  private seq = 0;
  private log: SeqEvent[] = [];
  private subs = new Set<(e: SeqEvent) => void>();
  private closed = false;

  constructor(
    readonly kind: AgentKind,
    readonly cwd: string,
    public config: AgentConfig,
    id?: string,
  ) {
    this.id = id ?? randomUUID();
  }

  get lastSeq() {
    return this.seq;
  }

  emit(ev: AgentEvent): void {
    if (ev.type === "session") this.agentSessionId = ev.agentSessionId;
    if (ev.type === "status") this.busy = ev.busy;
    if (ev.type === "turn_end") this.busy = false;
    const e: SeqEvent = { seq: ++this.seq, at: Date.now(), ev };
    this.log.push(e);
    if (this.log.length > MAX_EVENTS) this.log.splice(0, this.log.length - MAX_EVENTS);
    this.lastActive = e.at;
    for (const fn of [...this.subs]) {
      try {
        fn(e);
      } catch {
        /* a broken subscriber must not stop the run */
      }
    }
  }

  since(seq: number): SeqEvent[] {
    return this.log.filter((e) => e.seq > seq);
  }

  subscribe(fn: (e: SeqEvent) => void): () => void {
    this.subs.add(fn);
    this.lastActive = Date.now();
    return () => {
      this.subs.delete(fn);
      this.lastActive = Date.now();
    };
  }

  get watchers() {
    return this.subs.size;
  }

  get isClosed() {
    return this.closed;
  }

  configure(patch: AgentConfig): void {
    this.config = patch;
    this.onConfig();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.shutdown();
    this.subs.clear();
  }

  abstract prompt(text: string, uuid: string): void;
  abstract respond(permissionId: string, allow: boolean, message?: string): boolean;
  abstract interrupt(): void;
  /** Called after the composer changes model / approvals / effort. */
  protected onConfig(): void {}
  protected abstract shutdown(): Promise<void>;
}
