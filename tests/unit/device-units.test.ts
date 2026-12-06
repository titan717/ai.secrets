import { describe, expect, it } from "vitest";
import { parseRepo, parseSkillMd } from "../../src/env/skills.js";
import { spawnPty } from "../../src/terminal/pty.js";
import { claudeArgs, claudePermissionMode, toolTitle } from "../../src/agents/claude.js";
import { cursorArgs, cursorTool } from "../../src/agents/cursor.js";
import { parseConfig } from "../../src/agents/types.js";

describe("skills", () => {
  it("parses repos and rejects traversal", () => {
    expect(parseRepo("antigem/antigem_plugins")).toEqual({ owner: "antigem", name: "antigem_plugins" });
    expect(parseRepo("https://github.com/Leonxlnx/cook.git")).toEqual({ owner: "Leonxlnx", name: "cook" });
    expect(parseRepo("../../etc")).toBeNull();
    expect(parseRepo("a/b;rm -rf")).toBeNull();
  });
  it("reads SKILL.md frontmatter", () => {
    expect(parseSkillMd("---\nname: rea\ndescription: \"Reverse engineer\"\n---\nx", "f")).toEqual({ name: "rea", description: "Reverse engineer" });
    expect(parseSkillMd("# no frontmatter", "fallback").name).toBe("fallback");
  });
});

describe("agent args", () => {
  it("never bypasses permissions", () => {
    for (const m of ["ask", "edits", "all", "plan"] as const) expect(claudePermissionMode(m)).not.toBe("bypassPermissions");
    const a = claudeArgs(parseConfig({ mode: "plan", thinking: false, model: "opus" }, { mode: "ask", thinking: true }), "sid", true);
    expect(a).toContain("--resume=sid");
    expect(a).toEqual(expect.arrayContaining(["--permission-mode", "plan", "--thinking", "disabled", "--model", "opus"]));
    expect(toolTitle("Bash", { command: "ls -la" })).toBe("ls -la");
  });
  it("builds cursor args and maps tool calls", () => {
    const a = cursorArgs(parseConfig({ mode: "plan" }, { mode: "ask", thinking: true }), "/w", "hi", "s1");
    expect(a).toEqual(expect.arrayContaining(["--mode", "plan", "--resume", "s1", "--workspace", "/w"]));
    expect(a).not.toContain("--force");
    expect(a.at(-1)).toBe("hi");
    expect(cursorTool({ editToolCall: { args: { path: "a.ts" } } }).name).toBe("Edit");
  });
});

describe("python pty fallback", () => {
  it("echoes and resizes", async () => {
    const prev = process.env.SECRETS_AI_PTY;
    process.env.SECRETS_AI_PTY = "python";
    try {
      const p = spawnPty("/bin/sh", [], { cwd: "/tmp", env: { PATH: process.env.PATH, TERM: "xterm-256color" }, cols: 80, rows: 24 });
      let out = "";
      p.onData((d) => (out += d));
      const exited = new Promise<number>((r) => p.onExit(r));
      p.resize(123, 40);
      await new Promise((r) => setTimeout(r, 200));
      p.write("echo py-$((1+1)); stty size; exit\n");
      await exited;
      expect(out).toContain("py-2");
      expect(out).toContain("40 123");
    } finally {
      if (prev === undefined) delete process.env.SECRETS_AI_PTY;
      else process.env.SECRETS_AI_PTY = prev;
    }
  });
});

import { pairLink } from "../../src/cli/commands/pair.js";
describe("pair link", () => {
  it("puts the token in the fragment", () => {
    const l = pairLink("https://secretsgg.vercel.app/", "https://a-b.trycloudflare.com", "tok/+=");
    expect(l).toBe("https://secretsgg.vercel.app/connect#u=https%3A%2F%2Fa-b.trycloudflare.com&t=tok%2F%2B%3D");
  });
});

import { startTunnel } from "../../src/cli/commands/pair.js";
import { writeFileSync as wf, chmodSync, mkdtempSync as mk } from "node:fs";
import { join as pj } from "node:path";
import { tmpdir as td } from "node:os";
describe("cloudflared tunnel", () => {
  const fake = (body: string) => {
    const f = pj(mk(pj(td(), "cf-")), "cloudflared");
    wf(f, `#!/bin/sh\n${body}\n`);
    chmodSync(f, 0o755);
    return f;
  };
  it("waits for a registered connection", async () => {
    const t = await startTunnel(fake('echo "INF |  https://abc-def.trycloudflare.com |" >&2; sleep 0.2; echo "INF Registered tunnel connection connIndex=0" >&2; sleep 5'), "http://127.0.0.1:1");
    expect(t.url).toBe("https://abc-def.trycloudflare.com");
    t.proc.kill();
  });
  it("reports why it never connected", async () => {
    await expect(startTunnel(fake('echo "INF |  https://abc-def.trycloudflare.com |" >&2; echo "ERR edge discovery: lookup failed" >&2; sleep 5'), "http://x", 800)).rejects.toThrow(/never connected.*edge discovery/);
  });
});

import { parseCursorModels } from "../../src/agents/models.js";
describe("cursor models", () => {
  it("parses the models command", () => {
    const out = "Available models\n\n\x1b[1mcomposer-2 - Composer 2 (current)\x1b[0m\nsonnet-4.6 - Claude 4.6 Sonnet\nTip: use --model <id>\n";
    expect(parseCursorModels(out)).toEqual([
      { id: "composer-2", label: "Composer 2", isDefault: true },
      { id: "sonnet-4.6", label: "Claude 4.6 Sonnet", isDefault: false },
    ]);
  });
});

describe("forking", () => {
  it("claude forks from another transcript only on the first spawn", () => {
    const cfg = parseConfig({}, { mode: "ask", thinking: true });
    expect(claudeArgs(cfg, "new", false, "old").slice(-3)).toEqual(["--resume=old", "--fork-session", "--session-id=new"]);
    expect(claudeArgs(cfg, "new", true, "old").at(-1)).toBe("--resume=new");
  });
});

import { parseGhStatus } from "../../src/env/github.js";
describe("gh auth status", () => {
  it("reads the active account without keeping the token", () => {
    const out = `github.com\n  ✓ Logged in to github.com account octo-cat (keyring)\n  - Active account: true\n  - Git operations protocol: https\n  - Token: gho_************************************\n  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'\n`;
    const a = parseGhStatus(out)!;
    expect(a).toEqual({ login: "octo-cat", host: "github.com", scopes: ["gist", "read:org", "repo", "workflow"], protocol: "https" });
    expect(JSON.stringify(a)).not.toContain("gho_");
  });
  it("handles the older format and signed-out output", () => {
    expect(parseGhStatus("github.com\n  ✓ Logged in to github.com as mona (oauth_token)\n  ✓ Git operations for github.com configured to use ssh protocol.\n")).toMatchObject({ login: "mona", protocol: "ssh" });
    expect(parseGhStatus("You are not logged into any GitHub hosts. To log in, run: gh auth login")).toBeUndefined();
  });
});
