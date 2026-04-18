# Current State — Cross-Session Coordination Ledger

Read this before writing any code. Update it before and after your session.

## Project Status

- **Version**: 0.1.0 (pre-release)
- **Repo visibility**: private (`ellyseum/claudio` on GitHub)
- **Build**: passing (`pnpm run build` → tsc + vite)
- **Tests**: 558/558 vitest pass across 43 files (plus separate web UI suite)
- **Commits on main**: 17
- **npm**: not published
- **Brain surgery**: active (`~/.claude/projects/<project-slug>/memory` → `.context/memory/`)

## Active Sessions

When starting work, register here. Clear when done. Sessions touching overlapping modules must coordinate first.

| Session ID | Touching | Task Summary |
|------------|----------|--------------|
| — | — | — |

## What Exists

**Core runtime** (`src/`)
- PTY wrapper (`pty.ts`) + SessionManager (`session.ts`) supporting N concurrent Claude children with per-session sandboxes
- Event bus (`event-bus.ts`), hook engine (`hooks.ts`), bridge hook router (`bridge.ts`)
- Plugin system: `plugin-api.ts`, `plugin-loader.ts`, `plugin-gen.ts`, `plugins.ts`
- Identity firewall (`identity.ts`), profiles (`profiles.ts`), snapshot/reload (`snapshot.ts`)
- Daemon (`daemon.ts`), thin client (`client.ts`), logger, console, ANSI helpers, names, tmux overlay

**20 builtin plugins** (`src/builtin/`)
- Session state: `session-parser`, `jsonl-watcher`, `auto-rename`, `context-awareness`
- Reload: `hot-reload` (3 layers)
- UI: `terminal` (Ctrl+L REPL), `tmux-status` (overlay), `web-server` (HTTP/WS/MCP)
- Automation: `ralph`, `recipe-runner`, `last`, `tui-capture`
- Integrations: `discord`, `voice-call`, `notifications`, `nectar`
- Security: `carapace-guard`, `audit`
- Sandboxing: `workspace` (FUSE), `ebpf-capture`

**Subsystems**
- Recipes + .clio (`src/recipes/`, `src/clio/`) — state-aware PTY scripting
- Notifications (`src/notifications/`) — ntfy + Twilio + Vapi with 5-level router
- Voice calls (`src/voice-call/`) — Twilio Media Streams + GCP STT/TTS + ngrok
- Discord (`src/discord/`) — webhooks + bot + Carapace scan
- MCP (`src/mcp/`) — HTTP server + legacy stdio
- Workspace (`src/workspace/`) — FUSE overlay + ACP claim guard
- Web UI (`src/web-ui/`) — vanilla TS + xterm.js, split-pane, PWA

**Tests**
- 43 vitest files, 558 tests in `src/**/*.test.ts`
- Separate web UI suite under `src/web-ui/__tests__/`
- 9 manual E2E scripts at repo root (require running daemon at `https://localhost:3001` with token `test123`)

## What's Next (priority order)

1. **Layer D hot-swap** — spec complete (`specs/layer-d-hot-swap.md`), implementation pending. Canary boot + pipe proxy, ~250 new lines.
2. **`checkpoint` MCP tool** — stubbed in `src/mcp/http-mcp.ts:418`. Needs JSONL chunking, embedding, vector-store integration.
3. **npm publish** — scope `@ellyseum/claudio`, CLI command `claudio`. Needs final README pass + publish workflow.
4. **Turtles test harness** — formalize Claude-wraps-Claude round-trip as an automated test.
5. **Identity scrub pass 2** — consider extracting user-configurable "owner name" profile field so voice prompts and MCP descriptions can personalize without baking an identity into source.

## Gotchas Learned

- `JOCELYN_PHONE_NUMBER` env var renamed to `CLAUDIO_DEFAULT_CALL_NUMBER` — legacy name still accepted as fallback (see `src/voice-call/secrets.ts`).
- Hardcoded `/home/<user>/` paths scrubbed from source; use `os.homedir()` or `HONEYBEE_PATH` env var going forward.
- `ngrok.ellyseum.dev` was a personal default — removed. Users set `NGROK_DOMAIN` env var if they want a pinned subdomain.
- The 3 dev chat scripts (`chat-opus.mjs`, `chat-with-claude.mjs`, `talk-to-claude.mjs`) still contain personal messaging — marked as "decide later" (delete, move to gitignored playground, or de-personalize).

## Session Log

| Date | What Happened |
|------|--------------|
| 2026-02-12 | Initial build — pty/hooks/identity/config/cli. Brain surgery patient zero. |
| 2026-02-13 | Plugin architecture rewrite. |
| 2026-02-14–22 | Auto-rename, session map, web UI, MCP server, Discord, recipes, audit, 415 tests passing. |
| 2026-03-01–15 | Voice plugin, daemon mode, `@ellyseum/claudio` rename, hot-reload fixes, consolidated to single HTTP server. |
| 2026-03-16–22 | JSONL watcher, plan mode capture, context-awareness, interrupt/checkpoint MCP tools, hot-reload race fix, instance sovereignty, auto-rename rewrite, Layer D spec. |
| 2026-04-18 | Scrub pass: hardcoded paths, identity references, personal domains. Repo made private. Doc refresh. |
