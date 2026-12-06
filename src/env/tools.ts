/**
 * "Where agents run": detect and install the coding CLIs on the paired device.
 * Only the fixed recipes below can run; the phone sends a tool id, never a command.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { childPath, findBin, versionOf } from "../agents/bins.js";

export type Platform = "termux" | "macos" | "linux" | "windows";

export function detectPlatform(env: NodeJS.ProcessEnv = process.env): Platform {
  if (env.TERMUX_VERSION || (env.PREFIX ?? "").includes("com.termux")) return "termux";
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export interface ToolDef {
  id: string;
  name: string;
  blurb: string;
  bins: string[];
  envOverride?: string;
  docs: string;
  /** Install recipes tried in order; each is argv for /bin/sh -c (fixed strings only). */
  install: Partial<Record<Platform | "any", string[]>>;
  update?: Partial<Record<Platform | "any", string[]>>;
  login?: string;
}

const NPM = (pkg: string) => `npm install -g ${pkg}`;

export const TOOLS: ToolDef[] = [
  {
    id: "claude",
    name: "Claude Code",
    blurb: "Anthropic's coding agent. Runs in chat with approvals from your phone.",
    bins: ["claude"],
    envOverride: "CLAUDE_BIN",
    docs: "https://docs.anthropic.com/en/docs/claude-code/setup",
    install: { termux: [NPM("@anthropic-ai/claude-code")], any: ["curl -fsSL https://claude.ai/install.sh | bash", NPM("@anthropic-ai/claude-code")] },
    update: { any: ["claude update", NPM("@anthropic-ai/claude-code@latest")] },
    login: "claude",
  },
  {
    id: "cursor",
    name: "Cursor CLI",
    blurb: "Cursor's agent harness, now shipped as part of Grok Build. Runs in chat, one turn at a time.",
    bins: ["cursor-agent", "agent"],
    envOverride: "CURSOR_AGENT_BIN",
    docs: "https://cursor.com/docs/cli/installation",
    install: { any: ["curl https://cursor.com/install -fsS | bash"] },
    update: { any: ["cursor-agent update"] },
    login: "cursor-agent login",
  },
  {
    id: "grok",
    name: "Grok Build",
    blurb: "The unified Grok Build CLI. Opens in a terminal tab.",
    bins: ["grok"],
    docs: "https://docs.x.ai/build/overview",
    install: { any: ["curl -fsSL https://x.ai/cli/unified/install.sh | bash"] },
    update: { any: ["grok update"] },
    login: "grok",
  },
  {
    id: "codex",
    name: "Codex",
    blurb: "OpenAI's coding agent over its app server, with approvals from your phone.",
    bins: ["codex"],
    envOverride: "CODEX_BIN",
    docs: "https://developers.openai.com/codex/cli",
    install: { macos: ["brew install --cask codex", NPM("@openai/codex")], any: [NPM("@openai/codex")] },
    update: { any: [NPM("@openai/codex@latest")] },
    login: "codex login",
  },
  {
    id: "opencode",
    name: "OpenCode",
    blurb: "Open source agent that powers bring-your-own-key chats on this bridge.",
    bins: ["opencode"],
    docs: "https://opencode.ai/docs",
    install: { termux: [NPM("opencode-ai")], any: ["curl -fsSL https://opencode.ai/install | bash", NPM("opencode-ai")] },
    update: { any: ["opencode upgrade", NPM("opencode-ai@latest")] },
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    blurb: "DeepSeek's terminal agent. Opens in a terminal tab.",
    bins: ["dsh"],
    docs: "https://www.npmjs.com/package/@deepseek-ai/dsh",
    install: { any: [NPM("@deepseek-ai/dsh")] },
    update: { any: [NPM("@deepseek-ai/dsh@latest")] },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    blurb: "Google's terminal agent. Opens in a terminal tab.",
    bins: ["gemini"],
    docs: "https://github.com/google-gemini/gemini-cli",
    install: { any: [NPM("@google/gemini-cli")] },
    update: { any: [NPM("@google/gemini-cli@latest")] },
  },
  {
    id: "gh",
    name: "GitHub CLI",
    blurb: "Lets agents open pull requests and read issues.",
    bins: ["gh"],
    docs: "https://cli.github.com",
    install: { termux: ["pkg install -y gh"], macos: ["brew install gh"], linux: ["(type apt-get >/dev/null 2>&1 && sudo -n apt-get install -y gh) || (type dnf >/dev/null 2>&1 && sudo -n dnf install -y gh)"] },
    login: "gh auth login",
  },
  {
    id: "tmux",
    name: "tmux",
    blurb: "Keeps terminal tabs running when your phone disconnects.",
    bins: ["tmux"],
    docs: "https://github.com/tmux/tmux/wiki/Installing",
    install: { termux: ["pkg install -y tmux"], macos: ["brew install tmux"], linux: ["(type apt-get >/dev/null 2>&1 && sudo -n apt-get install -y tmux) || (type dnf >/dev/null 2>&1 && sudo -n dnf install -y tmux)"] },
  },
  {
    id: "git",
    name: "Git",
    blurb: "Needed for skills from GitHub and for agents that commit.",
    bins: ["git"],
    docs: "https://git-scm.com/downloads",
    install: { termux: ["pkg install -y git"], macos: ["xcode-select --install"], linux: ["(type apt-get >/dev/null 2>&1 && sudo -n apt-get install -y git) || (type dnf >/dev/null 2>&1 && sudo -n dnf install -y git)"] },
  },
];

export interface ToolStatus {
  id: string;
  name: string;
  blurb: string;
  installed: boolean;
  version?: string;
  path?: string;
  docs: string;
  canInstall: boolean;
  login?: string;
}

export async function toolStatus(env: NodeJS.ProcessEnv = process.env): Promise<ToolStatus[]> {
  const platform = detectPlatform(env);
  const e = { ...env, PATH: childPath(env) };
  return Promise.all(
    TOOLS.map(async (t) => {
      const path = findBin(t.bins, t.envOverride ? env[t.envOverride] : undefined, e);
      const version = path ? await versionOf(path, t.id === "tmux" ? ["-V"] : ["--version"]) : undefined;
      return { id: t.id, name: t.name, blurb: t.blurb, installed: !!path, version, path, docs: t.docs, canInstall: !!recipes(t, platform, "install").length, login: t.login };
    }),
  );
}

function recipes(t: ToolDef, p: Platform, kind: "install" | "update"): string[] {
  const src = kind === "update" ? (t.update ?? t.install) : t.install;
  return src[p] ?? src.any ?? [];
}

export interface Job {
  id: string;
  tool: string;
  kind: "install" | "update";
  state: "running" | "done" | "failed";
  log: string;
  startedAt: number;
  endedAt?: number;
  subs: Set<(chunk: string, done?: Job["state"]) => void>;
}

export class InstallJobs {
  readonly jobs = new Map<string, Job>();
  constructor(private env: NodeJS.ProcessEnv) {}

  running(tool: string) {
    return [...this.jobs.values()].find((j) => j.tool === tool && j.state === "running");
  }

  start(toolId: string, kind: "install" | "update" = "install"): Job {
    const t = TOOLS.find((x) => x.id === toolId);
    if (!t) throw new Error(`unknown tool ${toolId}`);
    const existing = this.running(toolId);
    if (existing) return existing;
    const steps = recipes(t, detectPlatform(this.env), kind);
    if (!steps.length) throw new Error(`no automatic ${kind} for ${t.name} here. See ${t.docs}`);
    const job: Job = { id: randomBytes(6).toString("hex"), tool: toolId, kind, state: "running", log: "", startedAt: Date.now(), subs: new Set() };
    this.jobs.set(job.id, job);
    const push = (s: string) => {
      job.log = (job.log + s).slice(-200_000);
      for (const fn of job.subs) fn(s);
    };
    const finish = (state: Job["state"]) => {
      job.state = state;
      job.endedAt = Date.now();
      push(state === "done" ? `\n${t.name} is ready.\n` : `\n${t.name} could not be installed automatically. Manual steps: ${t.docs}\n`);
      for (const fn of job.subs) fn("", state);
    };
    const env = { ...this.env, PATH: childPath(this.env), CI: "1", NONINTERACTIVE: "1", DEBIAN_FRONTEND: "noninteractive" };
    delete (env as any).SECRETS_AI_TOKEN;
    const run = (i: number) => {
      if (i >= steps.length) return finish("failed");
      push(`$ ${steps[i]}\n`);
      const c = spawn("/bin/sh", ["-c", steps[i]!], { env, stdio: ["ignore", "pipe", "pipe"] });
      c.stdout.on("data", (d) => push(String(d)));
      c.stderr.on("data", (d) => push(String(d)));
      c.on("error", (e) => {
        push(`${e.message}\n`);
        run(i + 1);
      });
      c.on("close", (code) => {
        if (code === 0 && findBin(t.bins, undefined, env)) return finish("done");
        push(`(exit ${code})\n`);
        run(i + 1);
      });
    };
    run(0);
    return job;
  }
}
