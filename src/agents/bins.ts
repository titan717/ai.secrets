import { execFile } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

function isExec(p: string): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Search $PATH for `name` (no shell involved). */
export function which(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (isExec(p)) return p;
    }
  }
  return undefined;
}

/** Common install locations that are often missing from a non-login shell's PATH (npm -g, ~/.local, Termux). */
export function extraDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const h = env.HOME || homedir();
  const prefix = env.PREFIX; // Termux
  return [
    join(h, ".local", "bin"),
    join(h, ".claude", "local"),
    join(h, ".opencode", "bin"),
    join(h, ".npm-global", "bin"),
    join(h, ".bun", "bin"),
    join(h, ".grok", "bin"),
    join(h, ".cargo", "bin"),
    ...(prefix ? [join(prefix, "bin")] : []),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
  ];
}

/** Locate a binary: explicit env override, then PATH, then the extra dirs. */
export function findBin(names: string[], override?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (override && existsSync(override)) return override;
  for (const n of names) {
    const p = which(n, env);
    if (p) return p;
  }
  for (const dir of extraDirs(env)) for (const n of names) if (isExec(join(dir, n))) return join(dir, n);
  return undefined;
}

/** PATH used for child processes: the user's PATH plus the install dirs, so freshly installed CLIs are found. */
export function childPath(env: NodeJS.ProcessEnv = process.env): string {
  const seen = new Set<string>();
  return [...(env.PATH ?? "").split(delimiter), ...extraDirs(env)].filter((d) => d && !seen.has(d) && seen.add(d)).join(delimiter);
}

export function runCapture(bin: string, args: string[], timeoutMs = 8000, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: timeoutMs, env: env ?? process.env, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? ((err as any).code === "ENOENT" ? 127 : typeof (err as any).code === "number" ? (err as any).code : 1) : 0;
      resolve({ code, out: `${stdout ?? ""}${stderr ?? ""}` });
    });
    child.stdin?.end(); // never let a CLI sit waiting for input
  });
}

export async function versionOf(bin: string, args = ["--version"]): Promise<string | undefined> {
  const r = await runCapture(bin, args, 5000);
  if (r.code !== 0) return undefined;
  const m = /\d+\.\d+(?:\.\d+)?(?:[-.\w]*)?/.exec(r.out);
  return m ? m[0] : r.out.trim().split("\n")[0]?.slice(0, 60);
}
