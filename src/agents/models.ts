/**
 * Model lists for the composer's model picker, read from each CLI on this device so the app
 * never offers a model the CLI does not know. Results are cached for ten minutes.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { childPath, runCapture } from "./bins.js";
import { ClaudeSession } from "./claude.js";
import { CodexSession } from "./codex.js";
import { CursorSession } from "./cursor.js";
import type { AgentKind, Effort } from "./types.js";

export interface AgentModel {
  id: string;
  label: string;
  note?: string;
  efforts?: Effort[];
  isDefault?: boolean;
}

/** Claude Code accepts these aliases on every plan; they always point at the newest model. */
export const CLAUDE_MODELS: AgentModel[] = [
  { id: "", label: "Default", note: "What Claude Code picks for your plan", isDefault: true },
  { id: "opus", label: "Opus", note: "Most capable, for hard problems" },
  { id: "sonnet", label: "Sonnet", note: "Fast and strong for everyday coding" },
  { id: "haiku", label: "Haiku", note: "Quickest, for small edits" },
];

const cache = new Map<AgentKind, { at: number; models: AgentModel[] }>();

export async function listModels(kind: AgentKind, env: NodeJS.ProcessEnv, opts: { fresh?: boolean } = {}): Promise<AgentModel[]> {
  const hit = cache.get(kind);
  if (hit && !opts.fresh && Date.now() - hit.at < 10 * 60_000) return hit.models;
  let models: AgentModel[] = [];
  if (kind === "claude") models = ClaudeSession.bin(env) ? CLAUDE_MODELS : [];
  else if (kind === "codex") models = await codexModels(env);
  else if (kind === "cursor") models = await cursorModels(env);
  if (models.length) cache.set(kind, { at: Date.now(), models });
  return models;
}

/** Ask `codex app-server` for `model/list` (works before sign-in; it lists bundled presets). */
export function codexModels(env: NodeJS.ProcessEnv, timeoutMs = 12000): Promise<AgentModel[]> {
  const bin = CodexSession.bin(env);
  if (!bin) return Promise.resolve([]);
  return new Promise((resolve) => {
    const proc = spawn(bin, ["app-server"], { env: { ...env, PATH: childPath(env), NO_COLOR: "1" }, stdio: ["pipe", "pipe", "ignore"] });
    const done = (m: AgentModel[]) => {
      clearTimeout(timer);
      proc.kill();
      resolve(m);
    };
    const timer = setTimeout(() => done([]), timeoutMs);
    proc.on("error", () => done([]));
    const send = (o: unknown) => proc.stdin.write(JSON.stringify(o) + "\n");
    createInterface({ input: proc.stdout }).on("line", (line) => {
      let m: any;
      try {
        m = JSON.parse(line);
      } catch {
        return;
      }
      if (m.id === 1) {
        send({ method: "initialized" });
        send({ id: 2, method: "model/list", params: {} });
      } else if (m.id === 2) {
        const data = (m.result?.data ?? []) as any[];
        done(
          data
            .filter((x) => !x.hidden)
            .map((x) => ({
              id: String(x.model ?? x.id),
              label: String(x.displayName || x.model || x.id),
              note: x.description ? String(x.description).slice(0, 120) : undefined,
              efforts: (x.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort).filter((e: string) => ["low", "medium", "high", "xhigh", "max"].includes(e)),
              isDefault: !!x.isDefault,
            })),
        );
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "secrets-ai", title: "Mercury", version: "0.3.1" }, capabilities: null } });
  });
}

/** Parse `cursor-agent models` output: lines like `composer-2 - Composer 2 (current)`. */
export function parseCursorModels(out: string): AgentModel[] {
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trim();
    const m = /^([a-z0-9][\w.\-]*[a-z0-9])\s+[-–:]\s+(.+?)\s*$/i.exec(line);
    if (!m || seen.has(m[1]!)) continue;
    seen.add(m[1]!);
    const label = m[2]!.replace(/\s*\((current|default)\)\s*$/i, "");
    models.push({ id: m[1]!, label, isDefault: /\((current|default)\)/i.test(m[2]!) });
  }
  return models;
}

export async function cursorModels(env: NodeJS.ProcessEnv): Promise<AgentModel[]> {
  const bin = CursorSession.bin(env);
  if (!bin) return [];
  for (const args of [["models"], ["--list-models"]]) {
    const r = await runCapture(bin, args, 15000, { ...env, PATH: childPath(env), NO_COLOR: "1" });
    if (r.code === 0) {
      const models = parseCursorModels(r.out);
      if (models.length) return [{ id: "", label: "Auto", note: "Cursor picks a model for you", isDefault: true }, ...models];
    }
  }
  return [];
}
