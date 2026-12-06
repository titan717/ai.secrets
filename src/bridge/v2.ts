/**
 * Bridge v2 resources mirrored by the Mercury app: projects, memory, connections, shares,
 * upcoming tasks and usage. Stored in one 0600 JSON file under the config dir.
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { AiConnection, AiConnectionKind, AiMemoryFact, AiProject, AiShareLink, AiUpcomingTask, AiUsageBudget, AiUsageSummary } from "../core/api.js";
import { configDir } from "../core/paths.js";
import { readJsonFile, writePrivateJson } from "../core/secure-file.js";
import { findBin } from "../agents/bins.js";
import type { AgentManager } from "../agents/manager.js";
import type { Bridge } from "./app.js";
import { HttpError } from "./app.js";

interface ShareRecord extends AiShareLink {
  items: unknown[];
}

interface V2Data {
  version: 1;
  projects: AiProject[];
  memory: AiMemoryFact[];
  connections: AiConnection[];
  shares: ShareRecord[];
  upcoming: AiUpcomingTask[];
  budget: AiUsageBudget | null;
}

const empty = (): V2Data => ({ version: 1, projects: [], memory: [], connections: [], shares: [], upcoming: [], budget: null });
const nowIso = () => new Date().toISOString();
const rid = (p: string) => `${p}_${randomBytes(8).toString("hex")}`;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function str(v: unknown, max: number, field: string, required = false): string {
  if (v === undefined || v === null) {
    if (required) throw new HttpError(400, "invalid_body", `${field} is required`);
    return "";
  }
  if (typeof v !== "string") throw new HttpError(400, "invalid_body", `${field} must be a string`);
  const s = v.trim();
  if (required && !s) throw new HttpError(400, "invalid_body", `${field} is required`);
  return s.slice(0, max);
}

function pickId(v: unknown, prefix: string): string {
  return typeof v === "string" && ID_RE.test(v) ? v : rid(prefix);
}

export class V2Store {
  private file: string;
  data: V2Data;
  constructor(env: NodeJS.ProcessEnv) {
    this.file = join(configDir(env), "bridge-v2.json");
    this.data = { ...empty(), ...readJsonFile<Partial<V2Data>>(this.file, {}) } as V2Data;
  }
  save() {
    writePrivateJson(this.file, this.data);
  }
}

export function usageSummary(b: Bridge, agents: AgentManager | undefined, budget: AiUsageBudget | null): AiUsageSummary {
  const perModel = new Map<string, { tokensIn: number; tokensOut: number; cost: number }>();
  const perDay = new Map<string, { tokensIn: number; tokensOut: number; cost: number }>();
  const add = (model: string, day: string, i: number, o: number, c: number) => {
    for (const [m, k] of [
      [perModel, model],
      [perDay, day],
    ] as const) {
      const r = m.get(k) ?? { tokensIn: 0, tokensOut: 0, cost: 0 };
      r.tokensIn += i;
      r.tokensOut += o;
      r.cost += c;
      m.set(k, r);
    }
  };
  for (const s of b.store.list()) add(b.settings().model || "opencode", new Date(s.updatedAt).toISOString().slice(0, 10), s.usage.inputTokens, s.usage.outputTokens, s.usage.costUsd);
  for (const r of agents?.list() ?? []) add(r.config.model ? `${r.kind}:${r.config.model}` : r.kind, new Date(r.updatedAt).toISOString().slice(0, 10), r.usage.inputTokens, r.usage.outputTokens, r.usage.costUsd);
  const total = [...perModel.values()].reduce((a, r) => ({ tokensIn: a.tokensIn + r.tokensIn, tokensOut: a.tokensOut + r.tokensOut, cost: a.cost + r.cost }), { tokensIn: 0, tokensOut: 0, cost: 0 });
  let percentUsed: number | null = null;
  if (budget && budget.amount > 0) {
    const since = budget.period === "day" ? nowIso().slice(0, 10) : nowIso().slice(0, 7);
    const rows = [...perDay.entries()].filter(([d]) => d.startsWith(since)).map(([, r]) => r);
    const used = rows.reduce((a, r) => a + (budget.kind === "usd" ? r.cost : r.tokensIn + r.tokensOut), 0);
    percentUsed = Math.min(999, Math.round((used / budget.amount) * 1000) / 10);
  }
  return {
    ...total,
    perModel: [...perModel.entries()].map(([model, r]) => ({ model, ...r })).sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut)),
    perDay: [...perDay.entries()].map(([date, r]) => ({ date, ...r })).sort((a, b) => a.date.localeCompare(b.date)),
    budget,
    percentUsed,
  };
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function itemText(it: any): { who: string; text: string } | null {
  if (!it || typeof it !== "object") return null;
  if (it.kind === "user") return { who: "You", text: String(it.text ?? "") };
  if (it.kind === "assistant") {
    const text = (Array.isArray(it.parts) ? it.parts : [])
      .filter((p: any) => p && p.type === "text")
      .map((p: any) => String(p.text ?? ""))
      .join("");
    return text ? { who: "Assistant", text } : null;
  }
  return null;
}

export function renderShare(s: ShareRecord): string {
  const rows = s.items
    .map(itemText)
    .filter(Boolean)
    .map((r) => `<article class="${r!.who === "You" ? "me" : "ai"}"><h2>${r!.who}</h2><p>${escapeHtml(r!.text).replace(/\n/g, "<br>")}</p></article>`)
    .join("\n");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(s.title)}</title>
<style>body{margin:0;background:#f6f4ef;color:#24303a;font:16px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:720px;margin:0 auto;padding:40px 20px}h1{font-size:24px;margin:0 0 24px}article{background:#fff;border:1px solid #e4e0d6;border-radius:16px;padding:16px 20px;margin:0 0 16px}article.me{background:#eef3f8}h2{font-size:13px;margin:0 0 4px;color:#5b6b78}p{margin:0;white-space:normal;word-wrap:break-word}footer{color:#7a8794;font-size:13px;margin-top:32px}</style></head>
<body><main><h1>${escapeHtml(s.title)}</h1>${rows || "<p>This conversation is empty.</p>"}<footer>Shared from Mercury on ${escapeHtml(s.createdAt.slice(0, 10))}</footer></main></body></html>`;
}

export function registerV2Routes(app: FastifyInstance, b: Bridge, agents?: AgentManager) {
  const st = new V2Store(b.env);
  const d = () => st.data;

  // Projects
  app.get("/v1/projects", async () => ({ projects: d().projects }));
  app.post("/v1/projects", async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const id = pickId(body.id, "prj");
    const project: AiProject = {
      id,
      name: str(body.name, 120, "name") || "Untitled project",
      workspace: str(body.workspace, 500, "workspace"),
      repo: str(body.repo, 200, "repo"),
      systemPrompt: str(body.systemPrompt, 20_000, "systemPrompt"),
      defaultModel: str(body.defaultModel, 200, "defaultModel"),
      createdAt: typeof body.createdAt === "string" ? body.createdAt : nowIso(),
      updatedAt: nowIso(),
    };
    d().projects = [project, ...d().projects.filter((p) => p.id !== id)];
    st.save();
    return { project };
  });
  app.patch<{ Params: { id: string } }>("/v1/projects/:id", async (req) => {
    const p = d().projects.find((x) => x.id === req.params.id);
    if (!p) throw new HttpError(404, "not_found", "unknown project");
    const body = (req.body ?? {}) as Record<string, unknown>;
    for (const [k, max] of [
      ["name", 120],
      ["workspace", 500],
      ["repo", 200],
      ["systemPrompt", 20_000],
      ["defaultModel", 200],
    ] as const)
      if (body[k] !== undefined) (p as any)[k] = str(body[k], max, k);
    p.updatedAt = nowIso();
    st.save();
    return { project: p };
  });
  app.delete<{ Params: { id: string } }>("/v1/projects/:id", async (req) => {
    const n = d().projects.length;
    d().projects = d().projects.filter((p) => p.id !== req.params.id);
    st.save();
    return { ok: d().projects.length < n };
  });

  // Usage
  app.get("/v1/usage", async () => usageSummary(b, agents, d().budget));
  app.put("/v1/usage/budget", async (req) => {
    const body = (req.body ?? {}) as Partial<AiUsageBudget>;
    if (!body.kind && body.amount === undefined) d().budget = null;
    else {
      if (body.kind !== "tokens" && body.kind !== "usd") throw new HttpError(400, "invalid_body", "kind must be tokens or usd");
      if (body.period !== "day" && body.period !== "month") throw new HttpError(400, "invalid_body", "period must be day or month");
      if (typeof body.amount !== "number" || !(body.amount > 0)) throw new HttpError(400, "invalid_body", "amount must be a positive number");
      d().budget = { kind: body.kind, amount: body.amount, period: body.period };
    }
    st.save();
    return { budget: d().budget };
  });

  // Memory
  app.get("/v1/memory", async () => ({ facts: d().memory }));
  app.post("/v1/memory", async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = str(body.text, 2000, "text", true);
    const fact: AiMemoryFact = {
      id: pickId(body.id, "mem"),
      text,
      source: body.source === "assistant" ? "assistant" : "user",
      status: body.status === "proposed" ? "proposed" : "approved",
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId.slice(0, 120) } : {}),
      createdAt: nowIso(),
    };
    d().memory = [fact, ...d().memory.filter((f) => f.id !== fact.id && f.text.toLowerCase() !== text.toLowerCase())].slice(0, 1000);
    st.save();
    return { fact };
  });
  app.delete<{ Params: { id: string } }>("/v1/memory/:id", async (req) => {
    const n = d().memory.length;
    d().memory = d().memory.filter((f) => f.id !== req.params.id);
    st.save();
    return { ok: d().memory.length < n };
  });

  // Connections
  const KINDS: AiConnectionKind[] = ["github", "secrets", "custom"];
  app.get("/v1/connections", async () => ({ connections: d().connections }));
  app.post("/v1/connections", async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = KINDS.includes(body.kind as AiConnectionKind) ? (body.kind as AiConnectionKind) : "custom";
    const url = str(body.url, 500, "url");
    if (url && !/^https?:\/\//i.test(url)) throw new HttpError(400, "invalid_body", "url must start with http:// or https://");
    const c: AiConnection = {
      id: pickId(body.id, "conn"),
      kind,
      name: str(body.name, 120, "name", true),
      enabled: body.enabled !== false,
      status: "untested",
      ...(url ? { url } : {}),
      ...(body.command ? { command: str(body.command, 500, "command") } : {}),
    };
    d().connections = [c, ...d().connections.filter((x) => x.id !== c.id)];
    st.save();
    return { connection: c };
  });
  app.patch<{ Params: { id: string } }>("/v1/connections/:id", async (req) => {
    const c = d().connections.find((x) => x.id === req.params.id);
    if (!c) throw new HttpError(404, "not_found", "unknown connection");
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.enabled === "boolean") {
      c.enabled = body.enabled;
      c.status = body.enabled ? "untested" : "disabled";
    }
    if (body.name !== undefined) c.name = str(body.name, 120, "name", true);
    st.save();
    return { connection: c };
  });
  app.delete<{ Params: { id: string } }>("/v1/connections/:id", async (req) => {
    const n = d().connections.length;
    d().connections = d().connections.filter((x) => x.id !== req.params.id);
    st.save();
    return { ok: d().connections.length < n };
  });
  app.post<{ Params: { id: string } }>("/v1/connections/:id/test", async (req) => {
    const c = d().connections.find((x) => x.id === req.params.id);
    if (!c) throw new HttpError(404, "not_found", "unknown connection");
    let ok = false;
    let message = "";
    if (c.kind === "github") {
      const token = b.secrets().githubToken;
      if (!token) message = "Add a GitHub token in Settings first.";
      else {
        const r = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "secrets-ai-bridge" }, signal: AbortSignal.timeout(8000) }).catch((e: Error) => e);
        if (r instanceof Error) message = `Could not reach GitHub: ${r.message}`;
        else if (r.ok) {
          ok = true;
          message = `Signed in as ${((await r.json()) as { login?: string }).login ?? "unknown"}`;
        } else message = `GitHub answered ${r.status}`;
      }
    } else if (c.url) {
      const r = await fetch(c.url, { method: "GET", signal: AbortSignal.timeout(8000) }).catch((e: Error) => e);
      ok = !(r instanceof Error) && r.status < 500;
      message = r instanceof Error ? `Could not reach ${c.url}: ${r.message}` : `Reached ${new URL(c.url).host} (${r.status})`;
    } else if (c.command) {
      const bin = c.command.split(/\s+/)[0]!;
      const path = findBin([bin], undefined, b.env);
      ok = !!path;
      message = path ? `Found ${bin} at ${path}` : `${bin} is not installed on this device`;
    } else message = "Nothing to test: add a URL or a command.";
    c.status = ok ? "connected" : "error";
    c.message = message;
    c.lastTestedAt = nowIso();
    st.save();
    return { ok, message, connection: c };
  });

  // Shares: a read-only snapshot served by this bridge at /share/:id (no token needed to read).
  app.post<{ Params: { id: string } }>("/v1/sessions/:id/share", async (req) => {
    const body = (req.body ?? {}) as { title?: unknown; items?: unknown; baseUrl?: unknown };
    if (!Array.isArray(body.items) || !body.items.length) throw new HttpError(400, "invalid_body", "items must be a non-empty array");
    if (JSON.stringify(body.items).length > 2_000_000) throw new HttpError(413, "too_large", "conversation is too large to share");
    const id = randomBytes(12).toString("base64url");
    const host = req.headers["x-forwarded-host"] ?? req.headers.host;
    const proto = (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
    const base = typeof body.baseUrl === "string" && /^https?:\/\//.test(body.baseUrl) ? body.baseUrl.replace(/\/+$/, "") : `${proto}://${host}`;
    const share: ShareRecord = { id, sessionId: req.params.id, title: str(body.title, 200, "title") || "Shared conversation", url: `${base}/share/${id}`, createdAt: nowIso(), items: body.items };
    d().shares = [share, ...d().shares].slice(0, 500);
    st.save();
    const { items: _items, ...link } = share;
    return { share: link };
  });
  app.get("/v1/shares", async () => ({ shares: d().shares.map(({ items: _i, ...l }) => l) }));
  app.delete<{ Params: { id: string } }>("/v1/shares/:id", async (req) => {
    const s = d().shares.find((x) => x.id === req.params.id);
    if (!s) throw new HttpError(404, "not_found", "unknown share");
    s.revokedAt = nowIso();
    s.items = [];
    st.save();
    return { ok: true };
  });
  app.get<{ Params: { id: string } }>("/share/:id", async (req, reply) => {
    const s = d().shares.find((x) => x.id === req.params.id);
    reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'").header("x-content-type-options", "nosniff");
    if (!s || s.revokedAt) return reply.code(404).type("text/html").send("<!doctype html><title>Not found</title><p>This link was turned off or never existed.</p>");
    return reply.type("text/html; charset=utf-8").send(renderShare(s));
  });

  // Upcoming tasks
  const STATUSES: AiUpcomingTask["status"][] = ["scheduled", "queued", "running", "done", "failed", "cancelled"];
  app.get("/v1/upcoming", async () => ({ tasks: [...d().upcoming].sort((a, b) => a.runAt.localeCompare(b.runAt)) }));
  app.post("/v1/upcoming", async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const runAt = str(body.runAt, 40, "runAt", true);
    if (Number.isNaN(Date.parse(runAt))) throw new HttpError(400, "invalid_body", "runAt must be an ISO date");
    const t: AiUpcomingTask = {
      id: pickId(body.id, "task"),
      title: str(body.title, 200, "title") || "Task",
      prompt: str(body.prompt, 20_000, "prompt", true),
      runAt: new Date(runAt).toISOString(),
      status: STATUSES.includes(body.status as any) ? (body.status as AiUpcomingTask["status"]) : "scheduled",
      ...(typeof body.projectId === "string" ? { projectId: body.projectId } : {}),
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
    };
    d().upcoming = [t, ...d().upcoming.filter((x) => x.id !== t.id)].slice(0, 500);
    st.save();
    return { task: t };
  });
  app.delete<{ Params: { id: string } }>("/v1/upcoming/:id", async (req) => {
    const n = d().upcoming.length;
    d().upcoming = d().upcoming.filter((x) => x.id !== req.params.id);
    st.save();
    return { ok: d().upcoming.length < n };
  });
}
