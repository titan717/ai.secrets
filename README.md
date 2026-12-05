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

---

## Security & Keys

- Binds to `127.0.0.1:8790` by default.
- Generates a Bearer token on first run in `~/.config/secrets-ai/config.json` (mode `0600`).
- All `/v1/*` routes require `Authorization: Bearer <token>`. There is no switch to turn this off. The token check hashes both sides and compares them in constant time.
- Browsers are refused unless their exact origin is listed in `SECRETS_AI_CORS_ORIGINS` (see [Connect from a browser](#connect-from-a-browser)). `*` and wildcards are ignored with a warning.
- Keys come from environment variables (`OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`), `~/.config/secrets-ai/config.json`, or per-request headers (`x-provider-key`).
- Keys and tokens are never written raw to `opencode.json` or logs.
- Write actions (`edit`, `bash`, GitHub writes, `draft_message`) emit `permission.request` events and support `allow`, `deny`, and `allow_session`.

---

## Run Modes

### 1. Terminal (`secrets-ai` CLI, no frontend required)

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

## Connect from a browser

Mercury's `/ai` screen talks to your own bridge straight from the browser. Nothing goes through
Mercury's servers: you paste the bridge URL and token into Mercury, and the token stays in that
browser's `localStorage`. For that to work the bridge must allow the web app's origin:

| Variable | Example | Why |
|---|---|---|
| `SECRETS_AI_CORS_ORIGINS` | `https://mercury.example.com,http://localhost:5173` | Exact origins (scheme, host, port) allowed to call the bridge from a browser. Comma separated. No `*`. |
| `HOST` | `127.0.0.1` | Keep the bridge on loopback. For remote access use an SSH tunnel or a TLS reverse proxy. |
| `SECRETS_AI_TOKEN` | (optional) | Fixed token; otherwise one is generated on first start. Print it with `secrets-ai auth token`. |

Local (same machine as the browser):

```bash
git clone https://github.com/titan717/ai.secrets && cd ai.secrets
pnpm install && pnpm build
SECRETS_AI_CORS_ORIGINS=https://mercury.example.com node dist/cli/index.js serve
node dist/cli/index.js auth token        # paste this into Mercury
```

Then enter `http://127.0.0.1:8790` and the token in Mercury and press Test connection.

Docker:

```bash
docker build -t secrets-ai .
docker run -d --name secrets-ai -p 127.0.0.1:8790:8790 \
  -e SECRETS_AI_CORS_ORIGINS=https://mercury.example.com \
  -v secrets-ai-config:/home/node/.config/secrets-ai -v "$PWD:/workspace" secrets-ai
docker exec -it secrets-ai secrets-ai auth token
```

VPS: install `deploy/secrets-ai.service`, add `SECRETS_AI_CORS_ORIGINS=https://mercury.example.com` to
`/etc/secrets-ai/secrets-ai.env`, keep `HOST=127.0.0.1` and put a TLS reverse proxy in front, e.g. Caddy:
`bridge.example.com { reverse_proxy 127.0.0.1:8790 }`. Use `https://bridge.example.com` in Mercury. An
https page cannot call a plain-http address that is not loopback (browsers block mixed content).

What the browser checks, and what the bridge answers:

- CORS: the bridge reflects the `Origin` only when it is on the list, and allows the `authorization`,
  `content-type`, `last-event-id` and `x-provider-key` headers.
- Private Network Access: Chrome sends `Access-Control-Request-Private-Network: true` when an https page
  calls `127.0.0.1`. The bridge answers `Access-Control-Allow-Private-Network: true` for listed origins only.
- `GET /v1/info` (Bearer) is the cheap probe behind Test connection: version, API generation, provider and
  which keys are stored (booleans only), OpenCode state, and whether your origin is allowed.

Safari blocks `http://127.0.0.1` from https pages. Use Chrome, Edge or Firefox, or run Mercury locally.

---

## Bridge API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Health check (no auth): `{ ok, version, opencode }` |
| `GET` | `/v1/info` | Authenticated probe: version, `api` generation, provider, stored-key booleans, OpenCode state, origin allowed |
| `POST` | `/v1/sessions` | Create workspace session |
| `GET` | `/v1/sessions` | List sessions |
| `POST` | `/v1/sessions/:id/messages` | Send prompt, stream normalized `AiEvent` SSE |
| `POST` | `/v1/sessions/:id/abort` | Abort running session |
| `POST` | `/v1/permissions/:id/respond` | Respond `{ decision: "allow" \| "deny" \| "allow_session" }` |
| `GET` | `/v1/models` | List models (`?provider=openrouter&free_tools=1`) |
| `GET` / `PUT` | `/v1/settings` | Read or update provider, model, effort, tools, systemPrompt |
| `POST` | `/v1/settings/test-connection` | Verify provider API key |

Planned resources (`/v1/projects`, `/v1/usage`, `/v1/memory`, `/v1/connections`, `/v1/sessions/:id/share`,
`/v1/shares/:id`, `/v1/upcoming`) answer `501 not_implemented`: the bridge does not store them yet, and clients keep them locally.

Legacy `/v1/chat`, `/v1/chat/:runId/confirm`, and `/v1/chat/:runId/stop` endpoints remain available for backward compatibility.

---

## Development & Tests

```bash
pnpm typecheck
pnpm test       # Vitest suite against tests/fake-opencode.mjs
pnpm build
```
