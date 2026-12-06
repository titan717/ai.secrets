# Changelog

All notable changes to ai.secrets. Dates are UTC.

## [0.3.1] - 2026-12-06

### Added
- `GET /v1/agent/models?agent=` lists the models each CLI reports itself (Codex `model/list`, `cursor-agent models`); Claude gets its aliases.
- Fork a Claude or Codex chat with `fork=<chatId>` on the agent WebSocket.
- `GET /v1/env/github` shows the gh login, scopes and git identity on the device (never the token); `PUT /v1/env/github/identity` sets `user.name` and `user.email`.
- Prebuilt package on every GitHub release: `npm install -g https://github.com/titan717/ai.secrets/releases/latest/download/secrets-ai.tgz`.

## [0.3.0] - 2026-12-06

### Added
- Device host for Mercury: Claude Code, Codex and Cursor chats over one WebSocket each, with live text, thinking, tool calls, permission requests, questionnaires, token usage and reconnect replay.
- Real terminals over WebSocket (node-pty, with a python3 pty fallback for Termux), kept alive in tmux when it is installed.
- `secrets-ai pair [--tunnel]` prints a one-tap pairing link; the tunnel waits for a registered Cloudflare connection before it prints anything.
- CLI installer and updater with fixed recipes for Termux, macOS and Linux, plus a GitHub skills installer.
- Projects, memory, connections, upcoming tasks, usage budgets and share pages are now stored on the device instead of returning placeholders.

### Fixed
- Version probes close stdin, so a CLI that waits for input can no longer stall device detection.

## [Unreleased]

### Changed
- Rebuilt from scratch as an OpenCode bridge. The previous implementation targeted OpenCode routes and events that do not exist in OpenCode 1.19.6, so it is removed, together with the serverless deploy configs (Vercel/Railway/Render), which cannot supervise a child process.

### Added
- `docs/OPENCODE-NOTES.md`: OpenCode facts verified against the real binary (routes, event lifecycle, opencode.json, key injection, per-model reasoning variants).
- Six real OpenCode event traces (`tests/fixtures/traces`), a scripted OpenAI-compatible mock LLM, and `scripts/record-traces.mjs`.
- `src/core`: event contract, HTTP API contract, presets contract, settings validation, 0600 auth/token store, redaction and logger.
- CI on Linux/macOS/Windows plus a real-OpenCode e2e job.
