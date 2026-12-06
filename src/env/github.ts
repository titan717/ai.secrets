/**
 * What the GitHub CLI on this device is signed in as, and the git commit identity.
 * Reads `gh auth status` (never the token itself) and `git config --global`.
 */
import { childPath, findBin, runCapture, versionOf } from "../agents/bins.js";

export interface GhAccount {
  login: string;
  host: string;
  scopes: string[];
  protocol?: string;
  gitUsesLogin: boolean;
}

/** Parse `gh auth status` for the active account. Token values are never kept. */
export function parseGhStatus(out: string): Omit<GhAccount, "gitUsesLogin"> | undefined {
  const lines = out.split(/\r?\n/);
  let host = "github.com";
  let cur: Omit<GhAccount, "gitUsesLogin"> | undefined;
  let first: typeof cur;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(line)) host = line;
    const m = /Logged in to (\S+) (?:account|as) ([A-Za-z0-9-]+)/.exec(line);
    if (m) {
      cur = { login: m[2] ?? "", host: m[1] || host, scopes: [] };
      first ??= cur;
      continue;
    }
    if (!cur) continue;
    const sc = /Token scopes:\s*(.*)$/.exec(line);
    if (sc) cur.scopes = (sc[1] ?? "").split(",").map((s) => s.trim().replace(/^'|'$/g, "")).filter((s) => s && s !== "none");
    const pr = /Git operations protocol:\s*(\w+)/.exec(line) ?? /configured to use (\w+) protocol/.exec(line);
    if (pr) cur.protocol = pr[1];
    if (/Active account:\s*true/.test(line)) first = cur;
  }
  return first;
}

export async function githubStatus(env: NodeJS.ProcessEnv) {
  const childEnv = { ...env, PATH: childPath(env), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
  const gh = findBin(["gh"], env.GH_BIN, env);
  const git = findBin(["git"], undefined, env);
  const version = gh ? await versionOf(gh) : undefined;
  let account: GhAccount | undefined;
  if (gh) {
    const r = await runCapture(gh, ["auth", "status"], 8000, childEnv);
    const a = parseGhStatus(r.out);
    if (a) {
      let gitUsesLogin = false;
      if (git) {
        const c = await runCapture(git, ["config", "--global", "--get-all", `credential.https://${a.host}.helper`], 4000, childEnv);
        gitUsesLogin = /gh(\.exe)?\s+auth\s+git-credential/.test(c.out);
      }
      account = { ...a, gitUsesLogin };
    }
  }
  const identity: { name?: string; email?: string } = {};
  if (git) {
    const n = await runCapture(git, ["config", "--global", "user.name"], 4000, childEnv);
    const e = await runCapture(git, ["config", "--global", "user.email"], 4000, childEnv);
    if (n.code === 0 && n.out.trim()) identity.name = n.out.trim();
    if (e.code === 0 && e.out.trim()) identity.email = e.out.trim();
  }
  return { gh: { installed: !!gh, version, path: gh }, account, identity, gitInstalled: !!git };
}

const SAFE = /^[^\r\n\0]{1,200}$/;

export async function setIdentity(env: NodeJS.ProcessEnv, name: string, email: string) {
  if (!SAFE.test(name) || !SAFE.test(email) || !/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error("name and a valid email are required");
  const git = findBin(["git"], undefined, env);
  if (!git) throw new Error("git is not installed on this device");
  const childEnv = { ...env, PATH: childPath(env) };
  for (const [k, v] of [["user.name", name], ["user.email", email]] as const) {
    const r = await runCapture(git, ["config", "--global", k, v], 4000, childEnv);
    if (r.code !== 0) throw new Error(r.out.trim() || `git config ${k} failed`);
  }
}
