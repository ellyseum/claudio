# Claudio Project Memory

## What Is Claudio

A Node.js PTY wrapper for Claude Code. Sits outside Claude's sandbox and wraps the CLI in a real `node-pty` child, so Claude sees a normal terminal — but Claudio owns the I/O stream, a plugin runtime, an event bus, a web UI (HTTP + WS + MCP), daemon mode, identity-based memory isolation, and layered hot-reload.

Conceptually: a three-level supervisor stack. `cli.ts` is a thin shell that forks `core.ts` (the reloadable engine) that runs N `claude` PTY children via `SessionManager`. 20 builtin plugins coordinate through a flat event bus.

## Current Status

- **Version**: 0.1.0 (pre-release, not yet published to npm)
- **Repo**: `ellyseum/claudio` on GitHub (**private**)
- **Commits on main**: 17
- **Build**: passing (`pnpm run build` → `dist/` + vite → `dist/web/`)
- **Tests**: 558 vitest tests pass across 43 files; web UI has its own vitest suite under `src/web-ui/__tests__/`
- **Brain surgery**: active — the project's Claude Code auto-memory dir under `~/.claude/projects/` is symlinked to `.context/memory/` in this repo

## Core Architecture

```
Ring 1: cli.ts — thin supervisor (owns terminal FD, never exits during reloads)
        └── respawns core.js on exit code 100 (Layer C hot reload)

Ring 2: core.ts — the engine
        ├── EventBus (flat key/value + pub/sub)
        ├── HookEngine (regex on PTY output, 8KB rolling buffer)
        ├── HookRouter (Claude Code lifecycle hooks via HTTP)
        ├── 20 plugins (topo-sorted by priority + after/before)
        └── SessionManager
            └── N PTY children, each a `claude` CLI with its own sandbox at ~/.claude/.claudio/<id>/

Ring 3: Claude CLI children (unaware they're wrapped)
```

Full module map and extension points live in `.claude/CLAUDE.md`. Don't duplicate them here.

## What's Shipped

**Core runtime**
- PTY wrapper with transparent I/O passthrough
- Multi-session supervisor with per-session sandbox (isolated JSONLs, per-session `settings.json`, shared memory via symlink)
- Event bus for plugin coordination
- Hook engine with rolling buffer, regex patterns, suppress/once semantics
- Identity-based memory firewall (`.identities.json` + `_active/` symlinks)
- Profiles (`~/.claudio/profiles.json`) with env files, clean mode, headless mode
- 3-tier Claude-plugin management (official / local sources / individual)
- Docker-style auto-generated instance names

**Reload + daemon**
- Layer A: browser auto-refresh on web asset change
- Layer B: kill + `--resume` all sessions on plugin change, with auto-continue snapshot
- Layer C: full engine respawn via exit code 100, state via `~/.claudio/hot-reload-snapshot.json`
- Layer D: spec'd in `specs/layer-d-hot-swap.md`, not yet implemented
- `claudio daemon start/stop/status/restart/logs` — detached headless mode
- `claudio --claudio-attach` thin WS client (tmux-attach equivalent)

**Web server (one HTTP port 3100+)**
- Single-page xterm.js UI with split-pane terminal tree, PWA (service worker, wake lock, push notifications)
- REST API for sessions/bus/audit, WebSockets for terminal/events/Claudio-REPL/voice-media-stream
- Password login (scrypt + rate limiting), bearer token auth
- MCP server at `/mcp` exposing 10 tools (chat, sessions, state, model, mode, reload, interrupt, checkpoint, call, speak)

**Plugins (20)**
- Session state extraction (glyph-based + JSONL tail)
- Terminal REPL (Ctrl+L), ralph auto-continue (Ctrl+R), status overlay
- Recipes + .clio playlists (YAML scripting)
- Audit (sanitized) + Nectar (unredacted with trace_id per turn)
- Context-window warnings, carapace prompt-injection scan
- Discord bot + webhook (bidirectional), voice calls (Twilio + GCP + ngrok)
- Notifications escalation (ntfy → SMS → Vapi/TTS)
- FUSE copy-on-write workspace (optional dep)
- eBPF SSL/TLS capture (optional, requires CAP_BPF)
- TUI capture for sequence reverse-engineering

## Planned / In-Flight

- **Layer D hot-swap** — spec'd in `specs/layer-d-hot-swap.md`. Canary boot + pipe-proxy design, ~250 new lines.
- **MCP `checkpoint` tool** — stub at `src/mcp/http-mcp.ts:418`. Phase 2 will chunk, embed, and summarize for vector store.
- **npm publish** — not yet. Scope is `@ellyseum/claudio`.
- **Turtles test** — formalized harness for Claude-wraps-Claude still pending.

## Origin

Born 2026-02-12 from the "claudorepo" concept (multi-repo Claude config management). Started as a plugin idea, pivoted to a PTY wrapper when the team realized: plugins run *inside* Anthropic's sandbox; a PTY wrapper runs *outside* and controls the I/O, not subject to Anthropic's hook limitations. "Hooks Anthropic doesn't expose" was the original killer requirement.

Since then: plugin management, daemon mode, multi-session, web UI, MCP, recipes, .clio, voice calls, notifications, Discord relay, audit trails, FUSE workspaces, hot-reload, and 20 builtin plugins.

## Conventions

- Edit `src/`, never `dist/`. Hot-reload watches `dist/` and picks up changes automatically when tsc rebuilds.
- `cli.ts` should never need edits — all engine logic lives in `core.ts`.
- Plugins compose via `order.priority` groups then topological sort by `after`/`before` within each group.
- Bus keys use dot-prefixes (`session.*`, `status.*`, `recipe.*`, etc.). See `.claude/CLAUDE.md` for the full convention.
- Per-session state goes in `sessions.<id>.*`; active-session mirrors live at `session.*`.
- Bridge hooks fail open by default — infrastructure errors don't block Claude.

## Brain Surgery Status

Active. The project's Claude Code auto-memory directory under `~/.claude/projects/` is a symlink to `.context/memory/` in this repo. Auto-memory writes land in git-trackable files; Claude has no awareness of the indirection.
