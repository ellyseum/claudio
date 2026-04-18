<!-- claudorepo -->
# Claudio — Claude Code Instructions

A Node.js PTY wrapper that sits outside Claude Code and provides transparent I/O interception, a plugin runtime, identity-based memory isolation, a web UI, MCP server, daemon mode, multi-session supervision, and layered hot-reload.

## What This Is (in one sentence)

A process supervisor (`cli.ts`) that forks a reloadable engine (`core.ts`) that runs N `claude` PTY children under a `SessionManager`, coordinated by 20 builtin plugins via a flat event bus, with an HTTP/WS/MCP server exposing everything over port 3100+.

## Architecture at a Glance

```
Ring 1: cli.ts (thin supervisor — owns the terminal FD, never exits during reloads)
        └── spawns core.js, respawns on exit code 100 (Layer C reload)

Ring 2: core.ts (the engine — everything reloadable)
        ├── EventBus (flat key/value + pub/sub)
        ├── HookEngine (regex scan on PTY output, 8KB rolling buffer)
        ├── HookRouter (dispatches Claude Code lifecycle hooks over HTTP)
        ├── 20 Plugins (topo-sorted by priority + after/before)
        └── SessionManager
            └── N Sessions, each = ClaudeIO(node-pty) + sandbox dir

Ring 3: Claude CLI children (unaware they're wrapped)
```

## Core Modules — Where Everything Lives

| File | What |
|------|------|
| `src/cli.ts` | Thin shell: spawn core.js with stdio:"inherit", forward signals, respawn on code 100 |
| `src/core.ts` | The engine. Parses `--claudio-*` flags, loads plugins, wires stdin/stdout pipelines, creates SessionManager, handles shutdown + Ctrl+X force-exit |
| `src/pty.ts` | `ClaudeIO` class — node-pty wrapper: spawn, write, resize, kill, exit |
| `src/session.ts` | `SessionManager` — N PTY children, active/backgrounded switching, per-session bus state save/restore |
| `src/hooks.ts` | `HookEngine` — regex pattern matching on PTY output with rolling buffer; suppress/once semantics |
| `src/bridge.ts` | `HookRouter` + bridge.js generator — HTTP endpoint for Claude Code's 6 lifecycle hooks |
| `src/event-bus.ts` | Pub/sub + key/value store. The decoupling seam between plugins |
| `src/plugin-api.ts` | `ClaudioPlugin` interface — init/destroy, onStdin/onStdout, subcommands, flags, keybindings, bridgeHandlers |
| `src/plugin-loader.ts` | `discoverBuiltins()`, topo sort w/ priority groups, flag parsing, help composition |
| `src/plugin-gen.ts` | Generates the per-profile Claude plugin with hooks.json → bridge.js |
| `src/plugins.ts` | Claude plugin management (3-tier: official / local sources / individual), CLI subcommands |
| `src/profiles.ts` | `~/.claudio/profiles.json` — env files, clean mode, Claude flags; per-session sandbox assembly at `~/.claude/.claudio/<sessionId>/` |
| `src/identity.ts` | Memory firewall — symlinks `_active/` from visible namespaces per `.identities.json` |
| `src/config.ts` | Loads user hook configs from `claudeio.config.mjs` (legacy path; plugins are the preferred extension point) |
| `src/snapshot.ts` | Layer C hot-reload state — sessions, web port/token, flags → `~/.claudio/hot-reload-snapshot.json` |
| `src/daemon.ts` | `claudio daemon start/stop/status/restart/logs` — detached headless instance |
| `src/client.ts` | Thin WS client for `claudio --claudio-attach` (tmux-attach equivalent) |
| `src/ralph.ts` | Tab-autosuggestion loop with file-watcher stale detection (library class) |
| `src/tmux.ts` | Status badge in terminal top-right via ANSI cursor save/restore; scroll-aware |
| `src/logger.ts` | Global logger → `~/.claudio/logs/claudio.log` with rotation |
| `src/console.ts` | Unified `claudioConsole.debug/info/warn/error` — routes to toast overlay + log |
| `src/names.ts` | Docker-style instance name generator (`goofy-sturgeon`) |
| `src/ansi.ts` | `stripAnsi()` used by session-parser, ralph, last |
| `src/claude-sessions.ts` | Read `~/.claude/history.jsonl` + project JSONLs to list resumable sessions |
| `src/tui-sequences.ts` | Empirical catalog of Claude Code's TUI bytes (keys, regex patterns, mode cycle) |
| `src/audit.ts` | Sanitized per-turn JSONL audit (AuditLogger class) |

## Subsystem Trees

| Tree | What |
|------|------|
| `src/builtin/` | 20 plugins (see below). Each implements `ClaudioPlugin` |
| `src/recipes/` | State-aware PTY scripting primitives (switchModel, submitPrompt, etc.) |
| `src/clio/` | .clio YAML parser + executor — linear recipe playlists |
| `src/nectar/` | Full unredacted audit client (trace_id per turn, complements audit) |
| `src/notifications/` | Ntfy + Twilio SMS/Voice + Vapi with 5-level escalation router |
| `src/voice-call/` | Twilio Media Streams + GCP STT/TTS + ngrok tunnel + conversation manager |
| `src/discord/` | Bidirectional: webhooks outbound, bot inbound w/ Carapace scan |
| `src/mcp/` | HTTP MCP server (mounted on web-server) + legacy stdio remote-server |
| `src/workspace/` | FUSE copy-on-write overlay + optional ACP claim enforcement |
| `src/web-ui/` | Separate Vite app — xterm.js panes, split tree, PWA. Built to `dist/web/` |

## The 20 Builtin Plugins

Init order (priority groups, topo-sorted within):

| Priority | Plugin | Purpose |
|---:|---|---|
| -90 | tui-capture | Raw PTY JSONL capture for sequence discovery (gated by --tui-capture) |
| -80 | workspace | FUSE overlay mount (sets workspace.cwd before SessionManager reads) |
| -60 | terminal | Ctrl+L → `claudio>` REPL (alt screen buffer, bus gates io.muted/io.captured) |
| -50 | session-parser | Glyph-driven state extraction (●/⎿/spinner/⏵, tasks, blocking) per-session |
| -50 | carapace-guard | UserPromptSubmit injection scan (fails open; blocks warn only) |
| -45 | jsonl-watcher | Tails Claude's JSONL for token usage, interrupts, compactions, plans |
| -40 | hot-reload | 3-layer reload engine (web/session/self) with content hashing |
| -40 | recipe-runner | RecipeExecutor + .clio script runner |
| -40 | auto-rename | Names sessions, polls JSONL for resume ID, persists `~/.claudio/session-map.json` |
| -30 | web-server | Single HTTP server: `/`, `/api/*`, `/mcp`, `/ws/terminal/:id`, `/ws/events`, `/ws/claudio`, `/ws/media-stream` |
| -20 | audit | Sanitized per-turn JSONL (gated by --audit) |
| -18 | nectar | Full unredacted audit (gated by --nectar, writes to ~/.honeyb/) |
| -15 | context-awareness | Injects `[ctx-left: N%]` on PreToolUse when context drops |
| -15 | ebpf-capture | Kernel SSL/TLS capture via CAP_BPF (gated by --ebpf) |
| 0 | ralph | Auto-continue via Tab (Ctrl+R to toggle) |
| 0 | voice-call | Twilio + GCP STT/TTS (gated by --voice-call) |
| 10 | discord | Webhook outbound + bot inbound (gated by --discord) |
| 10 | notifications | Ntfy/SMS/voice escalation (gated by --notify) |
| 100 | tmux-status | Status overlay (always on unless --claudio-no-status) |
| — | last | `claudio last [name]` subcommand (runs after auto-rename) |

## Build & Test

```bash
pnpm install
pnpm run build              # tsc → dist/ + vite build src/web-ui → dist/web/
pnpm run dev                # tsc --watch (hot-reload plugin picks up changes)
pnpm run dev:web            # vite dev server for web UI on :5173
pnpm test                   # vitest run (43 files, 558 tests in src/**/*.test.ts)
pnpm run test:web           # web UI tests (happy-dom)

# Runtime
node dist/cli.js [flags]    # equivalent to `claudio`
claudio                     # if bin linked
claudio daemon start        # headless mode
claudio --claudio-attach    # attach to running daemon as thin client
claudio plugin list         # inspect all 3 tiers of Claude plugins
claudio --tui-capture       # record PTY for sequence analysis
claudio --ralph             # auto-continue loop
claudio --clio foo.clio     # run a playlist
claudio --help              # composed help from all plugins
```

Tests: 43 vitest files / 558 tests in `src/**/*.test.ts` (excludes `src/web-ui/**` — that runs separately via `pnpm run test:web`). Plus 9 manual E2E scripts at repo root (`test-smoke.mjs`, `test-interactive.mjs`, `test-identity.mjs`, `test-sessions.mjs`, `test-bridge.mjs`, `test-live-session.mjs`, `test-web-events.mjs`, `test-sandbox.mjs`, `chat-*.mjs`). The E2E scripts need a running daemon at `https://localhost:3001` with token `test123`.

## Extension Points — Where to Add Things

| Want to... | Do this |
|------------|---------|
| Add a new plugin | New file in `src/builtin/yourplugin.ts`, add to the `Promise.all` in `plugin-loader.ts:9-37`. Implement `ClaudioPlugin` |
| Add a bridge hook handler | Your plugin's `bridgeHandlers: { UserPromptSubmit: async (req) => ... }` — multiple plugins can register, exit codes compose (max wins), outputs concat |
| Add a CLI flag | Your plugin's `flags: [{ name: "--foo", type: "boolean", description, default }]`. Use `ctx.flags["--foo"]` in init |
| Add a subcommand | Your plugin's `subcommands: { foo: { description, handler(args, ctx) } }`. Return `string[]` to rewrite args, or `void` to exit |
| Add a keybinding | Your plugin's `keybindings: [{ key: "\x12", label: "Ctrl+R", description, handler }]` |
| Add an MCP tool | `src/mcp/http-mcp.ts` TOOLS array + dispatch case in `createToolHandler` |
| Add a web API route | `src/builtin/web-server.ts` `handleApi()` (auth-required) or `handleRequest()` (public) |
| Add a recipe | `src/recipes/catalog.ts` — export a function returning a `Recipe` |
| Add a .clio step type | `src/clio/parser.ts` `setStepValue` + `src/clio/executor.ts` `executeStep` |
| Listen to session state | `ctx.bus.on("session", ...)` for active, `ctx.bus.on("sessions.<id>.state", ...)` per-session |
| Inject into the PTY | `ctx.write(data)` (routes to active session), or direct `session.pty.write(data)` for backgrounded |
| Save state across hot-reload | Key-prefix your data on the bus; extend `snapshot.ts` if you need it in the snapshot itself |

## Event Bus Key Convention

| Prefix | Meaning |
|--------|---------|
| `session.*` | Active session state (mode, model, activity, tokens, files, blocking, tasks, lastMessage, contextRemaining) |
| `sessions.<id>.*` | Per-session state for backgrounded sessions (state, conversationName, message event) |
| `status.*` | Status overlay inputs (status.ralph, status.session) |
| `recipe.*` | Recipe engine state (recipe.executor) |
| `jsonl.*` | JSONL-derived events (contextSize, contextPct, model, turnCount, etc.) |
| `voice.*` | Voice call state/handlers |
| `web.*` | Web server metadata (url, token, port, hookRouter) |
| `workspace.*` | FUSE workspace (cwd, diff, claim_blocked) |
| `hot-reload.*` | Hot-reload flags (active, autoContinueSessions) |
| `io.*` | PTY gates (muted, captured, stdin relay) |
| `terminal.enter` | Signal to enter terminal REPL mode |
| `ralph.command` | "on" / "off" / "toggle" |
| `pty.pid` | Active PTY PID |
| `sessions.manager` | The SessionManager instance (set by core.ts after plugin init) |
| `audit.logger`, `nectar.client` | Shared logger instances |

## Critical Invariants

- **Edit `src/`, never `dist/`.** `tsc --watch` + hot-reload plugin rebuilds and swaps automatically.
- **`cli.ts` should never change.** All engine logic lives in `core.ts` and survives Layer C reloads.
- **Plugin priority groups are independent.** `after`/`before` only work within a single priority group. Cross-group ordering is priority-only.
- **`sessions.manager` is set lazily.** Plugins that need it must poll — use the `bus.on("session", check) + setTimeout(100) fallback` pattern (see `session-parser.ts:607-621` for the reference).
- **Check `hot-reload.active` before PTY writes.** During Layer B/C kills the PTY FD is dying; writes crash or lose data. Reference: `voice-call.ts:363`.
- **Bus state save/restore only covers `session.*`, `status.ralph`, `status.session`, `profile.ralph`.** Other keys survive switches but are not per-session isolated.
- **Bridge hooks fail open by default.** On timeout or router error, `HookRouter.handleHook` returns `{ exitCode: 0 }` — never block Claude on infrastructure failure.
- **Carapace exclusions are intentional.** `carapace-guard` (scanning user prompts) fails *open* if carapace is missing. Discord bot + voice callbacks fail *closed* (inbound text can't be trusted without the scanner).
- **`--mcp-config` is passed inline as JSON.** Do NOT put URL-based MCP servers in `plugin.json` — Claude Code's plugin loader hangs.
- **HookEngine buffer is 8KB.** Patterns spanning >8KB of PTY output will miss. Use `jsonl-watcher` for structured data; use `session-parser` for glyph-driven state; use HookEngine only for short string patterns.
- **Each session has its own sandbox at `~/.claude/.claudio/<sessionId>/`.** Don't write session-specific state to global `~/.claude/`.

## Gotchas

- The `--io-*` flags are an alias for `--claudio-*` (rewritten in `core.ts:78`).
- `Ctrl+X` = graceful force-exit (kills live sessions with escalating Ctrl+C, then dies). Triple `SIGINT` within 2s also force-exits.
- `Ctrl+L` = toggle Claudio terminal REPL.
- `Ctrl+R` = toggle Ralph.
- `Ctrl+Z` is *blocked* in raw mode (would suspend the whole tree).
- Forcing "new" with `--claudio-new` (default) means each `claudio` invocation is sovereign. `--claudio-attach` connects to an existing daemon as a thin WS client.
- The temp plugin directory at `~/.claudio/profiles/<profile>/plugin/` is regenerated on every launch. Don't hand-edit.
- `dist/` and `node_modules/` are in `.gitignore`. Build before publishing.

## Testing Approach

- **Unit tests (vitest)** colocated as `*.test.ts` next to source. Run with `pnpm test`.
- **Web UI tests** use happy-dom in `src/web-ui/__tests__/`. Run with `pnpm run test:web`.
- **E2E scripts at repo root** use real PTYs or an assumed running daemon. Run manually.
- **Prefer library-class testing.** `ralph.ts`, `audit.ts`, `snapshot.ts`, `session-parser.ts` all have classes extracted from plugins so they're unit-testable.
- **The `tui-capture` plugin** emits JSONL for `scripts/analyze-captures.mjs` to reverse-engineer Claude Code's TUI sequences. Regenerate `tui-sequences.ts` when Claude Code updates.

## Project Paths

All projects live under `~/projects/`. When referring to a project by name (e.g. "honeybee"), check there first.

## Brain Surgery Status

Active. The project's Claude Code auto-memory directory under `~/.claude/projects/` is a symlink to `.context/memory/` in this repo. Auto-memory writes land in `.context/memory/` and are git-trackable. Claude has no awareness of the indirection; operates normally.
