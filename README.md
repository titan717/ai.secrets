# ai.secrets

AI bridge service and `secrets-ai` CLI for **Secrets**. It supervises the headless OpenCode CLI (`opencode serve`), normalizes its SSE events into a clean `AiEvent` stream, enforces localhost Bearer auth, and exposes both MCP servers (`secrets-mcp` and `github-mcp`).

```
secrets frontend / secrets-ai CLI
        │  HTTP + SSE (Normalized AiEvent)
        ▼
ai.secrets bridge (Fastify, 127.0.0.1:8790, Bearer auth)
        │  HTTP + SSE (/session, /event, /permissions)
        ▼
opencode serve (supervised per workspace, auto-restart)
        │
        ▼
OpenRouter / Gemini + MCP (github-mcp, secrets-mcp)
```

## Your device runs the agents

Version 0.3 turns the bridge into a device host for the Mercury app. Run it on your PC, a VPS or a Termux phone and Mercury talks to it directly:

| Agent | How it runs | Approvals |
|---|---|---|
| Claude Code | `claude -p` stream-json with `--permission-prompt-tool stdio`, one long-lived process per chat, resumed with `--resume` | Per action (Ask first / Allow edits / Allow all / Plan) |
| Codex | `codex app-server` JSON-RPC, `thread/start` or `thread/resume` | Per command and per file change |
| Cursor | `cursor-agent -p --output-format stream-json --stream-partial-output`, resumed with `--resume` | Print mode has none: Allow all adds `--force`, Plan adds `--mode plan` |
| OpenCode | the existing `/v1/sessions` API | Per action |
| Grok Build, DeepSeek Harness, Gemini, Antigravity, any shell | a real terminal (node-pty, or a python3 pty on Termux) | Inside the tool |

Pair a device:

```bash
secrets-ai pair            # prints https://secretsgg.vercel.app/connect#u=...&t=...
secrets-ai pair --tunnel   # same, through a cloudflared https tunnel (phones, Safari)
```

The token sits in the URL fragment, so it never reaches a server log. Rotate it with `secrets-ai auth rotate`. The bridge still binds to 127.0.0.1; the tunnel is the only way in from outside, and every request still needs the token.

Terminals live in tmux sessions named `mx-<id>` when tmux is installed, so they survive a bridge restart (`SECRETS_AI_TERM_TMUX=0` turns this off). The bridge never passes its own token to child processes.

Mercury can also install and update the CLIs (fixed per-platform recipes only, never arbitrary commands) and install skills from any GitHub repo that has `SKILL.md` files, for example `antigem/antigem_plugins`. Skills are linked into `~/.claude/skills` and `~/.config/opencode/skills`, and the bridge never overwrites a skill you made yourself.

---

## Security & Keys

- Binds to `127.0.0.1:8790` by default.
- Generates a Bearer token on first run in `~/.config/secrets-ai/config.json` (mode `0600`).
- All `/v1/*` routes require `Authorization: Bearer <token>` (set `DISABLE_BRIDGE_AUTH=1` only if needed for local browser dev).
- Keys come from environment variables (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`), `~/.config/secrets-ai/config.json`, or per-request headers (`x-provider-key`).
- Keys and tokens are never written raw to `opencode.json` or logs.
- Write actions (`edit`, `bash`, GitHub writes, `draft_message`) emit `permission.request` events and support `allow`, `deny`, and `allow_session`.

---

## Run Modes

### 1. Terminal (`secrets-ai` CLI, no frontend required)

Install the prebuilt package from the latest GitHub release:

```bash
npm install -g https://github.com/titan717/ai.secrets/releases/latest/download/secrets-ai.tgz
secrets-ai pair            # add --tunnel when pairing from a phone or another machine
```

Or from a clone:

```bash
pnpm install
pnpm build
node dist/cli/index.js init
node dist/cli/index.js serve        # starts bridge on 127.0.0.1:8790
node dist/cli/index.js chat         # interactive streaming chat with approval prompts
node dist/cli/index.js run "Summarize recent commits"
node dist/cli/index.js models --free-tools
```

### 2. Local Daemon (Termux on Android / macOS / Linux)

On Termux:
```bash
bash scripts/install-termux.sh
secrets-ai serve
```

### 3. VPS (systemd)

```bash
sudo cp deploy/secrets-ai.service /etc/systemd/system/secrets-ai.service
sudo systemctl daemon-reload
sudo systemctl enable --now secrets-ai
```

### 4. Docker

```bash
docker build -t ai.secrets .
docker run -d -p 127.0.0.1:8790:8790 \
  -e OPENROUTER_API_KEY=sk-or-v1-... \
  -e SECRETS_AI_TOKEN=your-bridge-token \
  ai.secrets
```

---

## Bridge API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check |
| `POST` | `/v1/sessions` | Create workspace session |
| `GET` | `/v1/sessions` | List sessions |
| `POST` | `/v1/sessions/:id/messages` | Send prompt, stream normalized `AiEvent` SSE |
| `POST` | `/v1/sessions/:id/abort` | Abort running session |
| `POST` | `/v1/permissions/:id/respond` | Respond `{ decision: "allow" \| "deny" \| "allow_session" }` |
| `GET` | `/v1/models` | List models (`?provider=openrouter&free_tools=1`) |
| `GET` / `PUT` | `/v1/settings` | Read or update provider, model, effort, tools, systemPrompt |
| `POST` | `/v1/settings/test-connection` | Verify provider API key |

| `GET` | `/v1/device` | Device name, platform, installed agents, terminal backend |
| `WS` | `/v1/agent/ws?agent=claude\|codex\|cursor&session=&cwd=&model=&mode=&effort=&thinking=&since=&fork=` | Agent chat: frames `prompt`, `permission`, `interrupt`, `config`; replays from `since`; `fork` copies a Claude or Codex chat |
| `GET` | `/v1/agent/models?agent=&fresh=1` | Models reported by the CLI itself |
| `GET` / `PATCH` / `DELETE` | `/v1/agent/sessions[/:id]` | Agent chat index (title, usage, config) |
| `GET` / `POST` / `DELETE` | `/v1/term/sessions[/:id]` | Terminals (`program`: shell, claude, cursor, grok, codex, opencode, dsh, gemini, antigravity) |
| `WS` | `/v1/term/ws?id=` | Terminal I/O: `in`, `resize` / `out`, `exit`, 512 KB scrollback replay |
| `GET` / `POST` | `/v1/env/tools`, `/v1/env/tools/:id/install`, `/v1/env/jobs/:id` | Detect, install and update CLIs with a streamed log |
| `GET` / `PUT` | `/v1/env/github`, `/v1/env/github/identity` | gh login and scopes (no token), git name and email |
| `GET` / `POST` / `PATCH` / `DELETE` | `/v1/skills[/:id]` | Skills from GitHub repos |
| `GET` / `POST` / `PATCH` / `DELETE` | `/v1/projects`, `/v1/memory`, `/v1/connections`, `/v1/upcoming`, `/v1/usage` | File-backed app data (`bridge-v2.json`) |
| `POST` / `GET` | `/v1/sessions/:id/share`, `/share/:id` | Read-only share pages, revocable |

WebSockets take the token as `?token=` or as a first frame `{"t":"auth","token":"..."}`; a bad token closes with code 4401. CORS allows the Mercury origins by default (`SECRETS_AI_APP_ORIGINS` overrides them) and answers Private Network Access preflights.

Legacy `/v1/chat`, `/v1/chat/:runId/confirm`, and `/v1/chat/:runId/stop` endpoints remain available for backward compatibility.

---

## Development & Tests

```bash
pnpm typecheck
pnpm test       # Vitest suite against tests/fake-opencode.mjs
pnpm build
```
