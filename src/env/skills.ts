/**
 * Skills from GitHub: shallow-clone `owner/repo`, find every SKILL.md inside, and link each skill
 * folder into ~/.claude/skills and ~/.config/opencode/skills so Claude Code and OpenCode load them.
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import { childPath, findBin } from "../agents/bins.js";
import { configDir } from "../core/paths.js";
import { readJsonFile, writePrivateJson } from "../core/secure-file.js";

export interface SkillEntry {
  name: string;
  description: string;
  path: string;
  enabled: boolean;
}
export interface SkillRepo {
  id: string;
  repo: string;
  ref?: string;
  addedAt: number;
  updatedAt: number;
  skills: SkillEntry[];
}

const REPO_RE = /^([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})$/;

export function parseRepo(input: string): { owner: string; name: string } | null {
  const s = input
    .trim()
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = s.split("/").slice(0, 2).join("/");
  const m = REPO_RE.exec(parts);
  if (!m || m[1] === "." || m[1] === ".." || m[2] === "." || m[2] === "..") return null;
  return { owner: m[1]!, name: m[2]! };
}

/** Front-matter `name:` and `description:` of a SKILL.md. */
export function parseSkillMd(text: string, fallback: string): { name: string; description: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  const get = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, "");
  return { name: get("name") || fallback, description: (get("description") || "").slice(0, 300) };
}

function findSkills(root: string, depth = 0, out: string[] = []): string[] {
  if (depth > 4) return out;
  let entries: string[] = [];
  try {
    entries = readdirSync(root);
  } catch {
    return out;
  }
  if (entries.includes("SKILL.md")) {
    out.push(root);
    return out;
  }
  for (const e of entries) {
    if (e.startsWith(".") || e === "node_modules") continue;
    const p = join(root, e);
    try {
      if (statSync(p).isDirectory()) findSkills(p, depth + 1, out);
    } catch {
      /* unreadable */
    }
  }
  return out;
}

function run(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(bin, args, { cwd, env: { ...env, PATH: childPath(env), GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("error", reject);
    c.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(out.trim().split("\n").slice(-2).join(" ") || `git exited ${code}`))));
  });
}

export class SkillsStore {
  private file: string;
  private root: string;
  private repos: SkillRepo[];

  constructor(private env: NodeJS.ProcessEnv) {
    this.root = join(configDir(env), "skills");
    this.file = join(configDir(env), "skills.json");
    this.repos = readJsonFile<{ repos?: SkillRepo[] }>(this.file, {}).repos ?? [];
  }

  targets(): string[] {
    const home = this.env.HOME || homedir();
    return [join(home, ".claude", "skills"), join(home, ".config", "opencode", "skills")];
  }

  list(): SkillRepo[] {
    return this.repos;
  }

  private save() {
    writePrivateJson(this.file, { version: 1, repos: this.repos });
  }

  private git() {
    const g = findBin(["git"], undefined, this.env);
    if (!g) throw new Error("Git is not installed on this device. Install it from Where agents run.");
    return g;
  }

  async add(input: string): Promise<SkillRepo> {
    const r = parseRepo(input);
    if (!r) throw new Error("Use owner/repo or a github.com link");
    const id = `${r.owner}__${r.name}`;
    if (this.repos.some((x) => x.id === id)) return this.update(id);
    const dir = join(this.root, id);
    mkdirSync(this.root, { recursive: true });
    rmSync(dir, { recursive: true, force: true });
    await run(this.git(), ["clone", "--depth", "1", `https://github.com/${r.owner}/${r.name}.git`, dir], this.root, this.env);
    const repo: SkillRepo = { id, repo: `${r.owner}/${r.name}`, addedAt: Date.now(), updatedAt: Date.now(), skills: this.scan(dir, []) };
    if (!repo.skills.length) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(`No SKILL.md found in ${repo.repo}`);
    }
    this.repos.push(repo);
    this.link(repo);
    this.save();
    return repo;
  }

  async update(id: string): Promise<SkillRepo> {
    const repo = this.repos.find((x) => x.id === id);
    if (!repo) throw new Error("unknown skill repo");
    const dir = join(this.root, id);
    await run(this.git(), ["pull", "--ff-only", "--depth", "1"], dir, this.env);
    this.unlink(repo);
    repo.skills = this.scan(dir, repo.skills);
    repo.updatedAt = Date.now();
    this.link(repo);
    this.save();
    return repo;
  }

  toggle(id: string, skill: string, enabled: boolean): SkillRepo {
    const repo = this.repos.find((x) => x.id === id);
    const s = repo?.skills.find((x) => x.name === skill);
    if (!repo || !s) throw new Error("unknown skill");
    this.unlink(repo);
    s.enabled = enabled;
    this.link(repo);
    this.save();
    return repo;
  }

  remove(id: string): boolean {
    const i = this.repos.findIndex((x) => x.id === id);
    if (i < 0) return false;
    this.unlink(this.repos[i]!);
    rmSync(join(this.root, id), { recursive: true, force: true });
    this.repos.splice(i, 1);
    this.save();
    return true;
  }

  private scan(dir: string, prev: SkillEntry[]): SkillEntry[] {
    return findSkills(dir).map((p) => {
      const meta = parseSkillMd(readFileSync(join(p, "SKILL.md"), "utf8"), basename(p));
      const name = meta.name.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 80) || basename(p);
      return { name, description: meta.description, path: relative(dir, p) || ".", enabled: prev.find((x) => x.name === name)?.enabled ?? true };
    });
  }

  private linkName(repo: SkillRepo, s: SkillEntry) {
    return s.name;
  }

  private link(repo: SkillRepo) {
    for (const t of this.targets()) {
      mkdirSync(t, { recursive: true });
      for (const s of repo.skills) {
        if (!s.enabled) continue;
        const dest = join(t, this.linkName(repo, s));
        const src = join(this.root, repo.id, s.path);
        if (existsSync(dest) || isLink(dest)) {
          // Never replace a skill the user made themselves; only refresh our own links.
          if (!isLink(dest) || !readlinkSync(dest).startsWith(this.root)) continue;
          unlinkSync(dest);
        }
        symlinkSync(src, dest, "dir");
      }
    }
  }

  private unlink(repo: SkillRepo) {
    for (const t of this.targets())
      for (const s of repo.skills) {
        const dest = join(t, this.linkName(repo, s));
        if (isLink(dest) && readlinkSync(dest).startsWith(join(this.root, repo.id))) unlinkSync(dest);
      }
  }
}

function isLink(p: string) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
