/**
 * Real terminals for the phone: a PTY per session (node-pty, or a tiny python3 pty helper when the
 * native module is missing, e.g. on Termux), wrapped in tmux when installed so builds and dev
 * servers survive a dropped connection or a bridge restart. Output is kept in a ring buffer so a
 * reconnecting phone repaints instantly.
 */
import { spawn as spawnChild, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { childPath, findBin } from "../agents/bins.js";

const RING_BYTES = 512 * 1024;

export interface PtyLike {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onData(fn: (d: string) => void): void;
  onExit(fn: (code: number) => void): void;
  readonly pid: number;
}

/** Interactive programs the phone can open in a terminal tab. Ids only; no free-form commands. */
export const TERMINAL_PROGRAMS: Record<string, { label: string; bins: string[]; args?: string[] }> = {
  shell: { label: "Shell", bins: [] },
  claude: { label: "Claude Code", bins: ["claude"] },
  cursor: { label: "Cursor", bins: ["cursor-agent", "agent"] },
  grok: { label: "Grok Build", bins: ["grok"] },
  codex: { label: "Codex", bins: ["codex"] },
  opencode: { label: "OpenCode", bins: ["opencode"] },
  antigravity: { label: "Antigravity", bins: ["agy", "antigravity"] },
  dsh: { label: "DeepSeek Harness", bins: ["dsh"] },
  gemini: { label: "Gemini CLI", bins: ["gemini"] },
};

const require = createRequire(import.meta.url);
let nodePty: any | null | undefined;
function loadNodePty(): any | null {
  if (nodePty !== undefined) return nodePty;
  try {
    nodePty = require("node-pty");
  } catch {
    nodePty = null;
  }
  return nodePty;
}

/** python3 helper: forks a pty, relays stdin/stdout, reads "cols rows\n" resizes on fd 3. */
const PY_HELPER = String.raw`
import os, pty, sys, select, struct, fcntl, termios, signal
cols, rows = int(sys.argv[1]), int(sys.argv[2])
argv = sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)
def setsize(c, r):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
setsize(cols, rows)
buf = b""
rfds = [fd, 0, 3]
while True:
    try:
        r, _, _ = select.select(rfds, [], [])
    except InterruptedError:
        continue
    if fd in r:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in r:
        data = os.read(0, 65536)
        if not data:
            rfds.remove(0)
        else:
            os.write(fd, data)
    if 3 in r:
        data = os.read(3, 1024)
        if not data:
            rfds.remove(3)
        else:
            buf += data
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    c, rr = line.split()
                    setsize(int(c), int(rr))
                    os.kill(pid, signal.SIGWINCH)
                except Exception:
                    pass
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else 0)
`;

function pythonPty(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): PtyLike {
  const py = findBin(["python3", "python"]);
  if (!py) throw new Error("No PTY backend: install node-pty or python3");
  const child: ChildProcess = spawnChild(py, ["-c", PY_HELPER, String(opts.cols), String(opts.rows), file, ...args], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const resizePipe = child.stdio[3] as NodeJS.WritableStream;
  return {
    pid: child.pid ?? 0,
    write: (d) => child.stdin?.write(d),
    resize: (c, r) => resizePipe?.write(`${c} ${r}\n`),
    kill: () => child.kill("SIGHUP"),
    onData: (fn) => {
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", fn);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", fn);
    },
    onExit: (fn) => child.on("exit", (code) => fn(code ?? 0)),
  };
}

export function spawnPty(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): PtyLike {
  const np = loadNodePty();
  if (np && process.env.SECRETS_AI_PTY !== "python") {
    const p = np.spawn(file, args, { name: "xterm-256color", cwd: opts.cwd, env: opts.env, cols: opts.cols, rows: opts.rows });
    return {
      pid: p.pid,
      write: (d) => p.write(d),
      resize: (c, r) => p.resize(c, r),
      kill: () => p.kill(),
      onData: (fn) => p.onData(fn),
      onExit: (fn) => p.onExit((e: { exitCode: number }) => fn(e.exitCode)),
    };
  }
  return pythonPty(file, args, opts);
}

export function ptyBackend(): "node-pty" | "python" | "none" {
  if (loadNodePty() && process.env.SECRETS_AI_PTY !== "python") return "node-pty";
  return findBin(["python3", "python"]) ? "python" : "none";
}

export interface TerminalInfo {
  id: string;
  title: string;
  program: string;
  cwd: string;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode?: number;
  tmux: boolean;
  createdAt: number;
}

export class Terminal {
  readonly info: TerminalInfo;
  private pty: PtyLike;
  private ring: string[] = [];
  private ringBytes = 0;
  private subs = new Set<(m: { t: "out"; d: string } | { t: "exit"; code: number }) => void>();

  constructor(info: TerminalInfo, file: string, args: string[], env: NodeJS.ProcessEnv) {
    this.info = info;
    this.pty = spawnPty(file, args, { cwd: info.cwd, env, cols: info.cols, rows: info.rows });
    this.pty.onData((d) => {
      this.ring.push(d);
      this.ringBytes += d.length;
      while (this.ringBytes > RING_BYTES && this.ring.length > 1) this.ringBytes -= this.ring.shift()!.length;
      for (const fn of this.subs) fn({ t: "out", d });
    });
    this.pty.onExit((code) => {
      this.info.alive = false;
      this.info.exitCode = code;
      for (const fn of this.subs) fn({ t: "exit", code });
    });
  }

  scrollback(): string {
    return this.ring.join("");
  }
  write(d: string) {
    if (this.info.alive) this.pty.write(d);
  }
  resize(cols: number, rows: number) {
    const c = Math.max(10, Math.min(500, Math.floor(cols)));
    const r = Math.max(4, Math.min(300, Math.floor(rows)));
    if (!Number.isFinite(c) || !Number.isFinite(r)) return;
    this.info.cols = c;
    this.info.rows = r;
    if (this.info.alive) this.pty.resize(c, r);
  }
  subscribe(fn: (m: { t: "out"; d: string } | { t: "exit"; code: number }) => void) {
    this.subs.add(fn);
    return () => this.subs.delete(fn);
  }
  kill() {
    if (this.info.alive) this.pty.kill();
  }
}

export class TerminalManager {
  readonly terms = new Map<string, Terminal>();
  private tmuxBin: string | undefined;

  constructor(
    private env: NodeJS.ProcessEnv,
    private workspace: string,
  ) {
    this.tmuxBin = env.SECRETS_AI_TERM_TMUX === "0" ? undefined : findBin(["tmux"], undefined, env);
  }

  get hasTmux() {
    return !!this.tmuxBin;
  }

  list(): TerminalInfo[] {
    return [...this.terms.values()].map((t) => ({ ...t.info })).sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string) {
    return this.terms.get(id);
  }

  create(opts: { program?: string; cwd: string; cols?: number; rows?: number; title?: string }): Terminal {
    const programId = opts.program ?? "shell";
    const prog = TERMINAL_PROGRAMS[programId];
    if (!prog) throw new Error(`unknown program ${programId}`);
    const shell = this.env.SHELL || findBin(["bash", "zsh", "sh"], undefined, this.env) || "/bin/sh";
    let file = shell;
    let args: string[] = ["-l"];
    if (prog.bins.length) {
      const bin = findBin(prog.bins, undefined, this.env);
      if (!bin) throw new Error(`${prog.label} is not installed on this device`);
      file = bin;
      args = prog.args ?? [];
    }
    const id = randomBytes(6).toString("hex");
    const env: NodeJS.ProcessEnv = { ...this.env, PATH: childPath(this.env), TERM: "xterm-256color", COLORTERM: "truecolor", HOME: this.env.HOME || homedir() };
    delete env.SECRETS_AI_TOKEN;
    let useTmux = false;
    if (this.tmuxBin) {
      useTmux = true;
      args = ["new-session", "-A", "-s", `mx-${id}`, "-c", opts.cwd, "--", file, ...args];
      file = this.tmuxBin;
      env.TMUX = "";
    }
    const info: TerminalInfo = {
      id,
      title: opts.title?.slice(0, 60) || prog.label,
      program: programId,
      cwd: opts.cwd,
      cols: clampInt(opts.cols, 80, 10, 500),
      rows: clampInt(opts.rows, 24, 4, 300),
      alive: true,
      tmux: useTmux,
      createdAt: Date.now(),
    };
    const t = new Terminal(info, file, args, env);
    this.terms.set(id, t);
    return t;
  }

  close(id: string): boolean {
    const t = this.terms.get(id);
    if (!t) return false;
    t.kill();
    if (t.info.tmux && this.tmuxBin) spawnChild(this.tmuxBin, ["kill-session", "-t", `mx-${id}`], { stdio: "ignore" }).on("error", () => {});
    this.terms.delete(id);
    return true;
  }

  /** Re-open tmux sessions left by a previous bridge run (`mx-<id>`), so builds keep their tabs. */
  async adopt(): Promise<number> {
    if (!this.tmuxBin) return 0;
    const names = await new Promise<string[]>((resolve) => {
      const c = spawnChild(this.tmuxBin!, ["list-sessions", "-F", "#{session_name}\t#{pane_current_path}"], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      c.stdout?.on("data", (d) => (out += d));
      c.on("error", () => resolve([]));
      c.on("close", () => resolve(out.split("\n").filter((l) => /^mx-[0-9a-f]{12}\t/.test(l))));
    });
    for (const line of names) {
      const [name, cwd] = line.split("\t");
      const id = name!.slice(3);
      if (this.terms.has(id)) continue;
      const env: NodeJS.ProcessEnv = { ...this.env, PATH: childPath(this.env), TERM: "xterm-256color", TMUX: "" };
      delete env.SECRETS_AI_TOKEN;
      const info: TerminalInfo = { id, title: "Restored", program: "shell", cwd: cwd || this.workspace, cols: 80, rows: 24, alive: true, tmux: true, createdAt: Date.now() };
      this.terms.set(id, new Terminal(info, this.tmuxBin, ["attach-session", "-t", name!], env));
    }
    return names.length;
  }

  /** Bridge shutdown: plain shells end; tmux-backed ones only detach and keep running. */
  detachAll() {
    for (const t of this.terms.values()) t.kill();
    this.terms.clear();
  }
}

function clampInt(v: unknown, d: number, lo: number, hi: number) {
  const n = typeof v === "number" ? Math.floor(v) : Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d;
}
