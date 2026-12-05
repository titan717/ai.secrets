# Changelog

All notable changes to ai.secrets. Dates are UTC.

## [Unreleased]

### Security
- Bearer check hashes both tokens to SHA-256 before `timingSafeEqual`, so a wrong-length token no longer returns early.
- `SECRETS_AI_CORS_ORIGINS` is an exact allow-list: `*`, wildcards, paths and non-http(s) values are ignored with a warning; origins are normalised before matching.
- Private Network Access: preflights that ask for it get `Access-Control-Allow-Private-Network: true`, for listed origins only.
- README no longer mentions a `DISABLE_BRIDGE_AUTH` switch (it never existed; auth cannot be turned off).

### Added
- `GET /v1/info` (Bearer): version, API generation (`api: 2`), provider and model, stored-key booleans, OpenCode state and whether the caller's origin is allowed. Used by Mercury's "Connect your bridge" test.
- README "Connect from a browser": the env vars and start commands for local, Docker and VPS.

### Changed
- Version 0.3.0.
- The planned v2 resources (projects, usage, memory, connections, shares, upcoming) answer `501 not_implemented` instead of returning made-up data (the share route used to return an invented URL).

### Changed
- Rebuilt from scratch as an OpenCode bridge. The previous implementation targeted OpenCode routes and events that do not exist in OpenCode 1.19.6, so it is removed, together with the serverless deploy configs (Vercel/Railway/Render), which cannot supervise a child process.

### Added
- `docs/OPENCODE-NOTES.md`: OpenCode facts verified against the real binary (routes, event lifecycle, opencode.json, key injection, per-model reasoning variants).
- Six real OpenCode event traces (`tests/fixtures/traces`), a scripted OpenAI-compatible mock LLM, and `scripts/record-traces.mjs`.
- `src/core`: event contract, HTTP API contract, presets contract, settings validation, 0600 auth/token store, redaction and logger.
- CI on Linux/macOS/Windows plus a real-OpenCode e2e job.
