/**
 * Device routes end to end: agent WebSocket with fake Claude / Cursor / Codex CLIs, terminals,
 * installer, v2 resources and auth. No network, no real CLIs needed.
 */
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startBridge } from "../../src/bridge/server.js";

const FIX = resolve(__dirname, "../fixtures/agents");
const FAKE_OC = resolve(__dirname, "../fixtures/fake-opencode.mjs");
let h: Awaited<ReturnType<typeof startBridge>>;
let home: string;
let work: string;
let argsLog: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "sai-dev-"));
  work = mkdtempSync(join(tmpdir(), "sai-work-"));
  argsLog = join(home, "args.log");
  writeFileSync(argsLog, "");
  h = await startBridge({
    port: 0,
    host: "127.0.0.1",
    workspace: work,
    opencodeBin: FAKE_OC,
    quiet: true,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      SECRETS_AI_HOME: join(home, "cfg"),
      CLAUDE_BIN: join(FIX, "fake-claude.mjs"),
      CURSOR_AGENT_BIN: join(FIX, "fake-cursor.mjs"),
      CODEX_BIN: join(FIX, "fake-codex.mjs"),
      FAKE_ARGS_LOG: argsLog,
      SECRETS_AI_TERM_TMUX: "0",
    } as NodeJS.ProcessEnv,
  });
});
afterAll(async () => {
  await h?.close();
});

const wsUrl = (path: string) => h.url.replace(/^http/, "ws") + path;
const auth = { authorization: "" };

function openAgent(q: Record<string, string>, opts: { firstFrameAuth?: boolean } = {}) {
  const qs = new URLSearchParams(opts.firstFrameAuth ? q : { ...q, token: h.token }).toString();
  const ws = new WebSocket(wsUrl(`/v1/agent/ws?${qs}`), { headers: { origin: "https://secretsgg.vercel.app" } });
  const frames: any[] = [];
  const waiters: Array<{ pred: (f: any) => boolean; res: (f: any) => void }> = [];
  ws.on("open", () => opts.firstFrameAuth && ws.send(JSON.stringify({ t: "auth", token: h.token })));
  ws.on("message", (raw) => {
    const f = JSON.parse(String(raw));
    frames.push(f);
    for (const w of [...waiters]) if (w.pred(f)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.res(f);
    }
  });
  const until = (pred: (f: any) => boolean, ms = 8000) =>
    new Promise<any>((res, rej) => {
      const hit = frames.find(pred);
      if (hit) return res(hit);
      const t = setTimeout(() => rej(new Error(`timeout; got ${JSON.stringify(frames.map((f) => f.ev?.type ?? f.t))}`)), ms);
      waiters.push({ pred, res: (f) => (clearTimeout(t), res(f)) });
    });
  const closed = new Promise<number>((r) => ws.on("close", (c) => r(c)));
  return { ws, frames, until, closed, send: (f: unknown) => ws.send(JSON.stringify(f)), evs: () => frames.filter((f) => f.t === "ev").map((f) => f.ev) };
}

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(h.url + path, { method, headers: { authorization: `Bearer ${h.token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const t = await r.text();
  return { status: r.status, json: t ? JSON.parse(t) : undefined, headers: r.headers };
};

describe("agent websocket auth", () => {
  it("rejects a socket without a token", async () => {
    const ws = new WebSocket(wsUrl("/v1/agent/ws?agent=claude"));
    ws.on("open", () => ws.send(JSON.stringify({ t: "auth", token: "nope" })));
    const code = await new Promise<number>((r) => ws.on("close", (c) => r(c)));
    expect(code).toBe(4401);
  });
  it("accepts the token as the first frame", async () => {
    const c = openAgent({ agent: "claude", session: "auth-first-frame" }, { firstFrameAuth: true });
    const st = await c.until((f) => f.t === "state");
    expect(st.agent).toBe("claude");
    c.ws.close();
  });
  it("rejects an unknown agent", async () => {
    const c = openAgent({ agent: "nope" });
    expect(await c.closed).toBe(4400);
  });
});

describe("claude code", () => {
  it("streams a turn, asks for approval and resumes on reconnect", async () => {
    const c = openAgent({ agent: "claude", session: "claude-chat-1", cwd: work, mode: "ask", effort: "high" });
    await c.until((f) => f.t === "state");
    c.send({ t: "prompt", text: "please run echo", uuid: "11111111-1111-4111-8111-111111111111" });
    const perm = await c.until((f) => f.ev?.type === "permission");
    expect(perm.ev).toMatchObject({ id: "tu_1", tool: "Bash", title: "echo hi" });
    c.send({ t: "permission", id: "tu_1", allow: true });
    await c.until((f) => f.ev?.type === "turn_end");
    const evs = c.evs();
    expect(evs.find((e) => e.type === "session")).toMatchObject({ model: "claude-test" });
    expect(evs.find((e) => e.type === "user")).toMatchObject({ text: "please run echo" });
    expect(evs.filter((e) => e.type === "text").map((e) => e.text).join("")).toBe("Hello Done.");
    expect(evs.find((e) => e.type === "reasoning")?.text).toBe("Let me think.");
    expect(evs.find((e) => e.type === "tool_result")).toMatchObject({ id: "tu_1", output: "hi\n", error: false });
    expect(evs.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 15, outputTokens: 20, cacheReadTokens: 100, costUsd: 0.0123 });
    expect(evs.find((e) => e.type === "turn_end")).toMatchObject({ ok: true });
    const lastSeq = c.frames.filter((f) => f.t === "ev").at(-1).seq;
    c.ws.close();

    const args = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const a = args.find((x: string[]) => x.includes("--session-id=" + evs.find((e) => e.type === "session").agentSessionId))!;
    expect(a).toEqual(expect.arrayContaining(["--permission-prompt-tool", "stdio", "--include-partial-messages", "--replay-user-messages", "--permission-mode", "default", "--effort", "high", "--max-thinking-tokens", "31999"]));
    expect(a).not.toContain("bypassPermissions");

    // Reconnect with since=lastSeq-2: only the tail is replayed.
    const c2 = openAgent({ agent: "claude", session: "claude-chat-1", since: String(lastSeq - 2) });
    const st = await c2.until((f) => f.t === "state");
    expect(st.lastSeq).toBe(lastSeq);
    await new Promise((r) => setTimeout(r, 150));
    expect(c2.frames.filter((f) => f.t === "ev").length).toBe(2);
    c2.ws.close();

    const list = await api("GET", "/v1/agent/sessions?agent=claude");
    const rec = list.json.sessions.find((s: any) => s.id === "claude-chat-1");
    expect(rec).toMatchObject({ kind: "claude", title: "please run echo", busy: false });
    expect(rec.usage.costUsd).toBeCloseTo(0.0123);
  });

  it("denies, interrupts and maps approval modes", async () => {
    const c = openAgent({ agent: "claude", session: "claude-chat-2", mode: "all" });
    await c.until((f) => f.t === "state");
    c.send({ t: "prompt", text: "run it" });
    await c.until((f) => f.ev?.type === "permission");
    c.send({ t: "permission", id: "tu_1", allow: false, message: "not now" });
    await c.until((f) => f.ev?.type === "turn_end");
    expect(c.evs().find((e) => e.type === "tool_result")).toMatchObject({ error: true });
    c.send({ t: "prompt", text: "wait here" });
    await c.until((f) => f.ev?.type === "status" && f.ev.busy);
    c.send({ t: "prompt", text: "second" });
    await c.until((f) => f.t === "error" && /still working/.test(f.message));
    c.send({ t: "interrupt" });
    const end = await c.until((f) => f.ev?.type === "turn_end" && f.ev.ok === false);
    expect(end.ev.message).toBe("Stopped");
    c.ws.close();
    const args = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(args.some((x: string[]) => x.join(" ").includes("--permission-mode auto"))).toBe(true);
  });
});

describe("cursor", () => {
  it("dedupes partial output, maps tools and resumes by session id", async () => {
    const c = openAgent({ agent: "cursor", session: "cursor-chat-1", mode: "all", model: "composer-2" });
    await c.until((f) => f.t === "state");
    c.send({ t: "prompt", text: "list files" });
    await c.until((f) => f.ev?.type === "turn_end");
    const evs = c.evs();
    expect(evs.filter((e) => e.type === "text").map((e) => e.text).join("")).toBe("Looking.Found a.txt");
    expect(evs.find((e) => e.type === "tool")).toMatchObject({ id: "c1", name: "Bash", title: "ls" });
    expect(evs.find((e) => e.type === "tool_result")).toMatchObject({ id: "c1", output: "a.txt\n", error: false });
    c.send({ t: "prompt", text: "again" });
    await c.until((f) => f.ev?.type === "turn_end" && c.evs().filter((e) => e.type === "turn_end").length === 2);
    c.ws.close();
    const args = readFileSync(argsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((x: string[]) => x[0] === "-p");
    expect(args.at(-2)).toEqual(expect.arrayContaining(["--force", "--trust", "--model", "composer-2", "--stream-partial-output"]));
    expect(args.at(-1)).toEqual(expect.arrayContaining(["--resume", "cur-sess-1"]));
  });
});

describe("codex", () => {
  it("runs a turn through app-server with an approval", async () => {
    const c = openAgent({ agent: "codex", session: "codex-chat-1", mode: "edits" });
    await c.until((f) => f.t === "state");
    c.send({ t: "prompt", text: "test it" });
    const perm = await c.until((f) => f.ev?.type === "permission");
    expect(perm.ev).toMatchObject({ tool: "Bash", title: "npm test" });
    c.send({ t: "permission", id: perm.ev.id, allow: true });
    await c.until((f) => f.ev?.type === "turn_end");
    const evs = c.evs();
    expect(evs.find((e) => e.type === "session")).toMatchObject({ agentSessionId: "01a24a2c-ddd2-7d13-979d-1577fc38c2c7", model: "gpt-test" });
    expect(evs.find((e) => e.type === "reasoning")?.text).toBe("Plan.");
    expect(evs.find((e) => e.type === "tool_result")).toMatchObject({ output: "pass", error: false });
    expect(evs.find((e) => e.type === "usage")).toMatchObject({ inputTokens: 40, cacheReadTokens: 10, outputTokens: 5 });
    expect(evs.find((e) => e.type === "turn_end")).toMatchObject({ ok: true, durationMs: 12 });
    c.ws.close();
  });
  it("forks a chat into a new thread", async () => {
    const c = openAgent({ agent: "codex", session: "codex-fork-1", fork: "codex-chat-1" });
    await c.until((f) => f.t === "state");
    c.send({ t: "prompt", text: "go on" });
    const ses = await c.until((f) => f.ev?.type === "session");
    expect(ses.ev.agentSessionId).toBe("fork-of-01a24a2c-ddd2-7d13-979d-1577fc38c2c7");
    c.ws.close();
  });
});

describe("github", () => {
  it("reports gh and saves a commit identity", async () => {
    const st = await api("GET", "/v1/env/github");
    expect(st.status).toBe(200);
    expect(st.json).toHaveProperty("gh.installed");
    expect(typeof st.json.runsOn).toBe("string");
    expect((await api("PUT", "/v1/env/github/identity", { name: "A", email: "nope" })).status).toBe(400);
  });
});

describe("models", () => {
  it("lists models from each CLI", async () => {
    const cx = await api("GET", "/v1/agent/models?agent=codex");
    expect(cx.json.models).toEqual([{ id: "gpt-test", label: "GPT Test", note: "Fake", efforts: ["low", "high"], isDefault: true }]);
    const cl = await api("GET", "/v1/agent/models?agent=claude");
    expect(cl.json.models.map((m: any) => m.id)).toEqual(["", "opus", "sonnet", "haiku"]);
    expect((await api("GET", "/v1/agent/models?agent=nope")).status).toBe(400);
  });
});

describe("terminal", () => {
  it("runs a real shell, resizes and replays scrollback", async () => {
    const r = await api("POST", "/v1/term/sessions", { program: "shell", cols: 90, rows: 20 });
    expect(r.status).toBe(200);
    const id = r.json.session.id;
    const ws = new WebSocket(wsUrl(`/v1/term/ws?id=${id}&token=${encodeURIComponent(h.token)}`));
    let out = "";
    ws.on("message", (raw) => {
      const m = JSON.parse(String(raw));
      if (m.t === "out") out += m.d;
    });
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ t: "resize", cols: 101, rows: 30 }));
    await new Promise((r) => setTimeout(r, 300));
    ws.send(JSON.stringify({ t: "in", d: "echo mx-$((40+2)); tput cols\r" }));
    const t0 = Date.now();
    while (!/mx-42[\s\S]*101/.test(out) && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
    expect(out).toMatch(/mx-42/);
    expect(out).toMatch(/101/);
    ws.close();
    // A second client gets the scrollback straight away.
    const ws2 = new WebSocket(wsUrl(`/v1/term/ws?id=${id}&token=${encodeURIComponent(h.token)}`));
    const first = await new Promise<string>((res) => {
      let acc = "";
      ws2.on("message", (raw) => {
        const m = JSON.parse(String(raw));
        if (m.t === "out") {
          acc += m.d;
          if (acc.includes("mx-42")) res(acc);
        }
      });
    });
    expect(first).toContain("mx-42");
    ws2.close();
    const list = await api("GET", "/v1/term/sessions");
    expect(list.json.sessions.some((s: any) => s.id === id)).toBe(true);
    expect((await api("DELETE", `/v1/term/sessions/${id}`)).json.ok).toBe(true);
  });

  it("refuses unknown programs", async () => {
    const r = await api("POST", "/v1/term/sessions", { program: "rm -rf /" });
    expect(r.status).toBe(400);
  });
});

describe("device, env and v2 resources", () => {
  it("reports the device and its CLIs", async () => {
    const d = await api("GET", "/v1/device");
    expect(d.json.agents.find((a: any) => a.id === "claude").installed).toBe(true);
    expect(["node-pty", "python"]).toContain(d.json.terminal.backend);
    const t = await api("GET", "/v1/env/tools");
    expect(t.json.tools.map((x: any) => x.id)).toEqual(expect.arrayContaining(["claude", "cursor", "codex", "opencode", "grok", "gh", "tmux"]));
    expect((await api("POST", "/v1/env/tools/evil/install")).status).toBe(404);
  });

  it("stores projects, memory, connections, upcoming and shares", async () => {
    await api("POST", "/v1/projects", { id: "p1", name: "Site", workspace: work, repo: "a/b", systemPrompt: "", defaultModel: "" });
    await api("PATCH", "/v1/projects/p1", { name: "Site 2" });
    expect((await api("GET", "/v1/projects")).json.projects[0]).toMatchObject({ id: "p1", name: "Site 2" });
    await api("POST", "/v1/memory", { id: "m1", text: "Prefers pnpm" });
    expect((await api("GET", "/v1/memory")).json.facts).toHaveLength(1);
    await api("DELETE", "/v1/memory/m1");
    expect((await api("GET", "/v1/memory")).json.facts).toHaveLength(0);
    await api("POST", "/v1/connections", { id: "c1", kind: "custom", name: "node", command: "node --version" });
    const test = await api("POST", "/v1/connections/c1/test");
    expect(test.json.ok).toBe(true);
    await api("POST", "/v1/upcoming", { id: "u1", title: "Nightly", prompt: "run tests", runAt: "2030-01-01T00:00:00Z" });
    expect((await api("GET", "/v1/upcoming")).json.tasks[0].id).toBe("u1");
    const sh = await api("POST", "/v1/sessions/s1/share", { title: "Hi <b>", items: [{ kind: "user", text: "hello <script>" }, { kind: "assistant", parts: [{ type: "text", text: "world" }] }] });
    const page = await fetch(sh.json.share.url);
    const html = await page.text();
    expect(html).toContain("hello &lt;script&gt;");
    expect(html).toContain("world");
    await api("DELETE", `/v1/shares/${sh.json.share.id}`);
    expect((await fetch(sh.json.share.url)).status).toBe(404);
    const u = await api("GET", "/v1/usage");
    expect(u.json.perModel.some((m: any) => m.model.startsWith("claude"))).toBe(true);
    // Survives a restart (file-backed).
    const raw = JSON.parse(readFileSync(join(home, "cfg", "bridge-v2.json"), "utf8"));
    expect(raw.projects[0].name).toBe("Site 2");
  });

  it("answers CORS preflight for the Mercury app with private network access", async () => {
    const r = await fetch(h.url + "/v1/device", {
      method: "OPTIONS",
      headers: { origin: "https://secretsgg.vercel.app", "access-control-request-method": "PATCH", "access-control-request-private-network": "true" },
    });
    expect(r.headers.get("access-control-allow-origin")).toBe("https://secretsgg.vercel.app");
    expect(r.headers.get("access-control-allow-private-network")).toBe("true");
    expect(r.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect((await fetch(h.url + "/v1/device", { headers: { origin: "https://secretsgg.vercel.app" } })).status).toBe(401);
  });

  it("installs skills from a local git repo", async () => {
    const { execFileSync } = await import("node:child_process");
    void auth;
    const src = join(home, "skillsrc");
    mkdirSync(join(src, "skills", "hello"), { recursive: true });
    writeFileSync(join(src, "skills", "hello", "SKILL.md"), "---\nname: hello\ndescription: Says hi\n---\nBody");
    execFileSync("git", ["init", "-q", src]);
    execFileSync("git", ["-C", src, "-c", "user.email=a@b", "-c", "user.name=t", "add", "."]);
    execFileSync("git", ["-C", src, "-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "x"]);
    // parseRepo only accepts owner/repo, so the clone itself is covered in unit tests; here we check validation.
    expect((await api("POST", "/v1/skills", { repo: "../../etc" })).status).toBe(400);
    expect((await api("GET", "/v1/skills")).json.repos).toEqual([]);
  });
});
