/**
 * Device routes for Mercury: coding agents over one normalized WebSocket, real terminals,
 * the CLI installer and skills from GitHub.
 *
 * WebSockets cannot send an Authorization header from a browser, so `/v1/agent/ws` and
 * `/v1/term/ws` take the bridge token as the first frame `{t:"auth",token}` (preferred) or `?token=`.
 */
import { randomUUID } from "node:crypto";
import { hostname, platform, release } from "node:os";
import type { FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import { verifyBearer } from "../core/auth.js";
import { AGENT_KINDS, AgentManager, resolveCwd } from "../agents/manager.js";
import { ClaudeSession } from "../agents/claude.js";
import { CodexSession } from "../agents/codex.js";
import { CursorSession } from "../agents/cursor.js";
import { listModels } from "../agents/models.js";
import type { AgentKind, ClientFrame, ServerFrame } from "../agents/types.js";
import { ptyBackend, TERMINAL_PROGRAMS, TerminalManager } from "../terminal/pty.js";
import { detectPlatform, InstallJobs, toolStatus, TOOLS } from "../env/tools.js";
import { SkillsStore } from "../env/skills.js";
import { githubStatus, setIdentity } from "../env/github.js";
import { HttpError, type Bridge, BRIDGE_VERSION } from "./app.js";

export interface DeviceServices {
  agents: AgentManager;
  terms: TerminalManager;
  jobs: InstallJobs;
  skills: SkillsStore;
}

export function createDeviceServices(b: Bridge): DeviceServices {
  return {
    agents: new AgentManager(b.env, b.defaultWorkspace),
    terms: new TerminalManager(b.env, b.defaultWorkspace),
    jobs: new InstallJobs(b.env),
    skills: new SkillsStore(b.env),
  };
}

const AUTH_TIMEOUT_MS = 5000;

/** Resolve once the socket proves it holds the bridge token (query or first frame). */
function authenticate(sock: WebSocket, b: Bridge, queryToken: string | undefined): Promise<boolean> {
  if (queryToken && verifyBearer(`Bearer ${queryToken}`, b.token)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => done(false), AUTH_TIMEOUT_MS);
    const onMsg = (raw: Buffer) => {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return done(false);
      }
      done(m?.t === "auth" && typeof m.token === "string" && verifyBearer(`Bearer ${m.token}`, b.token));
    };
    function done(ok: boolean) {
      clearTimeout(t);
      sock.off("message", onMsg);
      if (!ok) sock.close(4401, "unauthorized");
      resolve(ok);
    }
    sock.on("message", onMsg);
  });
}

function send(sock: WebSocket, f: ServerFrame | Record<string, unknown>) {
  if (sock.readyState === 1) sock.send(JSON.stringify(f));
}

export async function registerDeviceRoutes(app: FastifyInstance, b: Bridge, svc: DeviceServices) {
  await app.register(websocket, { options: { maxPayload: 1024 * 1024 } });
  void svc.terms.adopt().catch(() => 0);

  app.get("/v1/device", async () => {
    const tools = await toolStatus(b.env);
    const has = (id: string) => tools.find((t) => t.id === id)?.installed ?? false;
    return {
      name: hostname(),
      platform: detectPlatform(b.env),
      os: `${platform()} ${release()}`,
      bridge: BRIDGE_VERSION,
      workspace: b.defaultWorkspace,
      terminal: { backend: ptyBackend(), tmux: svc.terms.hasTmux },
      agents: [
        { id: "claude", name: "Claude Code", installed: !!ClaudeSession.bin(b.env), chat: true, approvals: true },
        { id: "cursor", name: "Cursor", installed: !!CursorSession.bin(b.env), chat: true, approvals: false },
        { id: "codex", name: "Codex", installed: !!CodexSession.bin(b.env), chat: true, approvals: true },
        { id: "opencode", name: "OpenCode", installed: has("opencode"), chat: true, approvals: true },
        { id: "grok", name: "Grok Build", installed: has("grok"), chat: false, approvals: false },
        { id: "dsh", name: "DeepSeek Harness", installed: has("dsh"), chat: false, approvals: false },
        { id: "gemini", name: "Gemini CLI", installed: has("gemini"), chat: false, approvals: false },
      ],
    };
  });

  // ---------- agents ----------
  app.get<{ Querystring: { agent?: string } }>("/v1/agent/sessions", async (req) => {
    const kind = AGENT_KINDS.includes(req.query.agent as AgentKind) ? (req.query.agent as AgentKind) : undefined;
    return { sessions: svc.agents.list(kind).map((r) => ({ ...r, busy: svc.agents.isBusy(r.id) })) };
  });
  app.patch<{ Params: { id: string } }>("/v1/agent/sessions/:id", async (req) => {
    const body = (req.body ?? {}) as { title?: unknown; config?: Record<string, unknown> };
    if (!svc.agents.record(req.params.id)) throw new HttpError(404, "not_found", "unknown chat");
    if (typeof body.title === "string" && body.title.trim()) svc.agents.rename(req.params.id, body.title.trim());
    if (body.config && typeof body.config === "object") svc.agents.configure(req.params.id, body.config);
    return { session: svc.agents.record(req.params.id) };
  });
  app.get<{ Querystring: { agent?: string; fresh?: string } }>("/v1/agent/models", async (req) => {
    const kind = req.query.agent as AgentKind;
    if (!AGENT_KINDS.includes(kind)) throw new HttpError(400, "invalid_agent", "agent must be claude, codex or cursor");
    return { agent: kind, models: await listModels(kind, b.env, { fresh: req.query.fresh === "1" }) };
  });
  app.delete<{ Params: { id: string } }>("/v1/agent/sessions/:id", async (req) => ({ ok: await svc.agents.remove(req.params.id) }));

  app.get<{ Querystring: Record<string, string | undefined> }>("/v1/agent/ws", { websocket: true }, async (sock, req) => {
    const q = req.query;
    if (!(await authenticate(sock, b, q.token))) return;
    const kind = q.agent as AgentKind;
    if (!AGENT_KINDS.includes(kind)) return void sock.close(4400, "agent must be claude, cursor or codex");
    const id = q.session && /^[A-Za-z0-9_-]{6,80}$/.test(q.session) ? q.session : randomUUID();
    let session;
    try {
      session = svc.agents.open(kind, id, q.cwd, { model: q.model, mode: q.mode, effort: q.effort, thinking: q.thinking === undefined ? undefined : q.thinking !== "0" && q.thinking !== "false" }, q.fork && /^[A-Za-z0-9_-]{6,80}$/.test(q.fork) ? q.fork : undefined);
    } catch (e) {
      send(sock, { t: "error", message: (e as Error).message });
      return void sock.close(4404, "cannot open chat");
    }
    const since = Number.parseInt(q.since ?? "0", 10);
    const state = (): ServerFrame => ({ t: "state", agent: kind, id, agentSessionId: session!.agentSessionId, cwd: session!.cwd, busy: session!.busy, config: session!.config, lastSeq: session!.lastSeq });
    send(sock, state());
    for (const e of session.since(Number.isFinite(since) ? since : 0)) send(sock, { t: "ev", ...e });
    const unsub = session.subscribe((e) => send(sock, { t: "ev", ...e }));
    const ping = setInterval(() => sock.readyState === 1 && sock.ping(), 25_000);
    sock.on("close", () => {
      clearInterval(ping);
      unsub();
    });
    sock.on("message", (raw: Buffer) => {
      let f: ClientFrame & { answers?: Record<string, string> };
      try {
        f = JSON.parse(String(raw));
      } catch {
        return send(sock, { t: "error", message: "frames must be JSON" });
      }
      switch (f.t) {
        case "prompt":
          if (typeof f.text !== "string" || !f.text.trim()) return send(sock, { t: "error", message: "text is required" });
          if (session!.busy) return send(sock, { t: "error", message: "The agent is still working. Stop it or wait for it to finish." });
          session!.prompt(f.text.slice(0, 200_000), typeof f.uuid === "string" && /^[0-9a-f-]{36}$/i.test(f.uuid) ? f.uuid : randomUUID());
          return;
        case "permission": {
          const answers = f.answers && typeof f.answers === "object" ? Object.fromEntries(Object.entries(f.answers).filter(([k, v]) => typeof k === "string" && typeof v === "string")) : undefined;
          const ok = (session as any).respond(String(f.id), !!f.allow, typeof f.message === "string" ? f.message : undefined, answers);
          if (!ok) send(sock, { t: "error", message: "That request was already answered." });
          return;
        }
        case "interrupt":
          return session!.interrupt();
        case "config":
          svc.agents.configure(id, (f.config ?? {}) as Record<string, unknown>);
          return send(sock, state());
        case "ping":
          return send(sock, { t: "pong" });
      }
    });
  });

  // ---------- terminals ----------
  app.get("/v1/term/sessions", async () => ({ sessions: svc.terms.list(), programs: Object.entries(TERMINAL_PROGRAMS).map(([id, p]) => ({ id, label: p.label })), backend: ptyBackend(), tmux: svc.terms.hasTmux }));
  app.post("/v1/term/sessions", async (req) => {
    const body = (req.body ?? {}) as { program?: unknown; cwd?: unknown; cols?: unknown; rows?: unknown; title?: unknown };
    if (ptyBackend() === "none") throw new HttpError(501, "no_pty", "This device has no terminal backend. Install python3 or node-pty.");
    let cwd: string;
    try {
      cwd = resolveCwd(typeof body.cwd === "string" ? body.cwd : undefined, b.defaultWorkspace);
    } catch (e) {
      throw new HttpError(400, "invalid_cwd", (e as Error).message);
    }
    try {
      const t = svc.terms.create({ program: typeof body.program === "string" ? body.program : "shell", cwd, cols: body.cols as number, rows: body.rows as number, title: typeof body.title === "string" ? body.title : undefined });
      return { session: t.info };
    } catch (e) {
      throw new HttpError(400, "cannot_start", (e as Error).message);
    }
  });
  app.delete<{ Params: { id: string } }>("/v1/term/sessions/:id", async (req) => ({ ok: svc.terms.close(req.params.id) }));

  app.get<{ Querystring: Record<string, string | undefined> }>("/v1/term/ws", { websocket: true }, async (sock, req) => {
    if (!(await authenticate(sock, b, req.query.token))) return;
    const t = svc.terms.get(req.query.id ?? "");
    if (!t) {
      send(sock, { t: "error", message: "This terminal was closed." });
      return void sock.close(4404, "unknown terminal");
    }
    send(sock, { t: "info", session: t.info });
    const back = t.scrollback();
    if (back) send(sock, { t: "out", d: back });
    if (!t.info.alive) send(sock, { t: "exit", code: t.info.exitCode ?? 0 });
    const unsub = t.subscribe((m) => send(sock, m));
    const ping = setInterval(() => sock.readyState === 1 && sock.ping(), 25_000);
    sock.on("close", () => {
      clearInterval(ping);
      unsub();
    });
    sock.on("message", (raw: Buffer) => {
      let m: any;
      try {
        m = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (m.t === "in" && typeof m.d === "string") t.write(m.d.slice(0, 64 * 1024));
      else if (m.t === "resize") t.resize(Number(m.cols), Number(m.rows));
    });
  });

  // ---------- environment ----------
  app.get("/v1/env/tools", async () => ({ platform: detectPlatform(b.env), tools: await toolStatus(b.env) }));
  app.post<{ Params: { id: string } }>("/v1/env/tools/:id/install", async (req) => {
    const kind = (req.body as { kind?: string } | undefined)?.kind === "update" ? "update" : "install";
    if (!TOOLS.some((t) => t.id === req.params.id)) throw new HttpError(404, "not_found", "unknown tool");
    try {
      const j = svc.jobs.start(req.params.id, kind);
      return { job: { id: j.id, tool: j.tool, kind: j.kind, state: j.state, log: j.log, startedAt: j.startedAt } };
    } catch (e) {
      throw new HttpError(400, "cannot_install", (e as Error).message);
    }
  });
  app.get<{ Params: { id: string }; Querystring: { offset?: string } }>("/v1/env/jobs/:id", async (req) => {
    const j = svc.jobs.jobs.get(req.params.id);
    if (!j) throw new HttpError(404, "not_found", "unknown job");
    const off = Math.max(0, Number.parseInt(req.query.offset ?? "0", 10) || 0);
    return { job: { id: j.id, tool: j.tool, kind: j.kind, state: j.state, startedAt: j.startedAt, endedAt: j.endedAt, log: j.log.slice(off), size: j.log.length } };
  });

  // ---------- GitHub CLI + commit identity ----------
  app.get("/v1/env/github", async () => {
    const st = await githubStatus(b.env);
    const plat = detectPlatform(b.env);
    return { ...st, runsOn: `${plat === "termux" ? "Android (Termux)" : plat === "macos" ? "macOS" : plat === "windows" ? "Windows" : "Linux"} · ${hostname()}` };
  });
  app.put("/v1/env/github/identity", async (req) => {
    const body = (req.body ?? {}) as { name?: unknown; email?: unknown };
    if (typeof body.name !== "string" || typeof body.email !== "string") throw new HttpError(400, "invalid_body", "name and email are required");
    try {
      await setIdentity(b.env, body.name.trim(), body.email.trim());
    } catch (e) {
      throw new HttpError(400, "cannot_save", (e as Error).message);
    }
    return { ok: true, identity: { name: body.name.trim(), email: body.email.trim() } };
  });

  // ---------- skills from GitHub ----------
  app.get("/v1/skills", async () => ({ repos: svc.skills.list(), targets: svc.skills.targets() }));
  app.post("/v1/skills", async (req) => {
    const repo = (req.body as { repo?: unknown } | undefined)?.repo;
    if (typeof repo !== "string") throw new HttpError(400, "invalid_body", "repo is required (owner/repo)");
    try {
      return { repo: await svc.skills.add(repo) };
    } catch (e) {
      throw new HttpError(400, "skill_error", (e as Error).message);
    }
  });
  app.post<{ Params: { id: string } }>("/v1/skills/:id/update", async (req) => {
    try {
      return { repo: await svc.skills.update(req.params.id) };
    } catch (e) {
      throw new HttpError(400, "skill_error", (e as Error).message);
    }
  });
  app.patch<{ Params: { id: string } }>("/v1/skills/:id", async (req) => {
    const body = (req.body ?? {}) as { skill?: unknown; enabled?: unknown };
    if (typeof body.skill !== "string" || typeof body.enabled !== "boolean") throw new HttpError(400, "invalid_body", "skill and enabled are required");
    try {
      return { repo: svc.skills.toggle(req.params.id, body.skill, body.enabled) };
    } catch (e) {
      throw new HttpError(404, "not_found", (e as Error).message);
    }
  });
  app.delete<{ Params: { id: string } }>("/v1/skills/:id", async (req) => ({ ok: svc.skills.remove(req.params.id) }));
}
