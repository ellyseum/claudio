# Claudio

[![quality](https://github.com/ellyseum/claudio/actions/workflows/quality.yml/badge.svg)](https://github.com/ellyseum/claudio/actions/workflows/quality.yml)
[![License: MIT](https://img.shields.io/github/license/ellyseum/claudio)](LICENSE)

A PTY wrapper for Claude Code. It runs the CLI in a real terminal outside Claude's sandbox, so Claudio owns the I/O stream: it runs a plugin runtime, exposes a web UI, an MCP server and a daemon mode, supervises multiple concurrent Claude sessions, and hot-reloads itself in three layers.

**Status**: 0.1.0, pre-release. Not yet on npm.

## Why

Claude Code's plugin system runs *inside* the CLI's sandbox. Claudio runs *outside* it — over a real PTY — which means:

- Intercept every byte of I/O (inject stdin, inspect stdout, scrape state)
- Compose arbitrary hooks on Claude's lifecycle events (via a generated bridge plugin)
- Supervise multiple Claude sessions in one process, switch between them, kill/resume at will
- Expose Claude over HTTP/WebSocket/MCP so other Claudes (or browser UIs) can drive it
- Hot-reload the engine without dropping the user's terminal

## What You Get

| Feature | Plug |
|---------|------|
| Multiple concurrent Claude sessions | Per-session sandboxed config dirs, active/backgrounded switching, per-session state tracking |
| Web UI | Single-page xterm.js terminals in a split-pane tree, PWA with push notifications, running on port 3100+ |
| MCP server | 10 tools: `chat`, `sessions`, `state`, `model`, `mode`, `reload`, `interrupt`, `checkpoint`, `call`, `speak` |
| Daemon mode | `claudio daemon start/stop/status/restart/logs` — headless, attach with `claudio --claudio-attach` |
| Identity firewall | Per-identity filtered memory view via symlink assembly |
| Profiles | `~/.claudio/profiles.json` — env files, Claude flags, clean-env mode, headless mode |
| Hot reload | Layer A (web refresh), B (kill + `--resume` sessions), C (full engine respawn) |
| 20 builtin plugins | Session state parsing, Ralph auto-continue, status overlay, Discord, voice calls (Twilio + GCP), notifications, audit trails, prompt-injection scan, FUSE workspaces, eBPF capture, and more |

## Install

Not yet published. For now:

```bash
git clone https://github.com/ellyseum/claudio
cd claudio
pnpm install
(cd src/web-ui && npm ci)
pnpm run build
node dist/cli.js              # or alias: claudio
```

Two plugins need packages that are not installed by default: `--workspace` requires `fuse-native`, `libfuse3-dev` and `fuse3`, and the prompt-injection scan in `carapace-guard` stays inactive unless `@honeybee-ai/carapace` is installed (it fails open).

## Quick Start

```bash
claudio                               # wrap Claude in a PTY, open web UI on :3100+
claudio daemon start                  # run headless, print URL + token + PID
claudio --claudio-attach              # attach to a running daemon
claudio --claudio-profile api         # use a specific profile from ~/.claudio/profiles.json
claudio --ralph                       # turn on Tab-autosuggestion loop (Ctrl+R to toggle)
claudio --audit                       # enable sanitized per-turn JSONL audit
claudio --nectar                      # enable full unredacted audit with trace IDs
claudio --discord                     # relay session events to Discord
claudio --notify                      # 5-level escalation (push → SMS → voice)
claudio --voice-call                  # Twilio + GCP STT/TTS voice calls
claudio --workspace --workspace-repo <url>  # FUSE copy-on-write workspace
claudio last [name]                   # resume a conversation by name
claudio --clio foo.clio               # run a .clio YAML playlist
claudio --tui-capture                 # record PTY for sequence reverse-engineering
claudio --help                        # composed help from all plugins
```

All `--claudio-*` flags can also be written as `--io-*`.

## Architecture

```
Ring 1: cli.ts — thin process supervisor (owns terminal FD)
        └── respawns core.js on exit code 100 (Layer C hot reload)

Ring 2: core.ts — the engine
        ├── EventBus (flat key/value + pub/sub)
        ├── HookEngine (regex scan on PTY output, 8KB rolling buffer)
        ├── HookRouter (dispatches Claude Code lifecycle hooks over HTTP)
        ├── 20 Plugins (priority-grouped + topo-sorted)
        └── SessionManager
            └── N Sessions, each = ClaudeIO(node-pty) + sandbox dir

Ring 3: Claude CLI children (unaware they're wrapped)
```

Source layout: `src/cli.ts` (supervisor), `src/core.ts` (engine), `src/builtin/` (plugins), `src/web-ui/` (browser UI), `src/clio/` (playlist runner).

## Plugin System

20 builtin plugins coordinate via a flat event bus. Each plugin implements `ClaudioPlugin`:

```typescript
import type { ClaudioPlugin } from "@ellyseum/claudio";

const plugin: ClaudioPlugin = {
  name: "my-plugin",
  description: "Something useful",
  order: { priority: 0, after: ["session-parser"] },
  flags: [{ name: "--my-flag", type: "boolean", description: "..." }],
  subcommands: { mycmd: { description: "...", handler(args, ctx) { /* ... */ } } },
  keybindings: [{ key: "\x01", label: "Ctrl+A", description: "...", handler() { /* ... */ } }],
  bridgeHandlers: {
    UserPromptSubmit: async (req) => ({ exitCode: 0, output: "extra context" }),
  },
  async init(ctx) { /* ... */ },
  async destroy() { /* ... */ },
  onStdin(data) { return data; },
  onStdout(data) { /* observe */ },
};
export default plugin;
```

Adding a plugin: drop a file in `src/builtin/` and import it in `plugin-loader.ts:9-37`. That's the contract.

## Development

```bash
pnpm run dev         # tsc --watch (hot-reload plugin picks up changes live)
pnpm run dev:web     # vite dev server for web UI on :5173
pnpm test            # vitest run
pnpm run test:web    # web UI tests (happy-dom)
pnpm run build       # production build → dist/ + dist/web/
```

The hot-reload plugin watches `dist/` — so `pnpm run dev` in one terminal and `claudio` running elsewhere will pick up changes automatically:

- Web asset change → browser refresh
- Plugin change → kill + `--resume` all sessions (auto-continues active work)
- Core engine change → full respawn with snapshot restore

## Configuration

| File | What |
|------|------|
| `~/.claudio/profiles.json` | Profile definitions (env files, Claude flags, clean mode, headless mode) |
| `~/.claudio/plugins.json` | Claude-plugin registry (sources + individual paths + disabled list) |
| `~/.claudio/session-map.json` | Named conversations ↔ resume IDs (managed by auto-rename plugin) |
| `~/.claudio/web-auth.json` | Scrypt-hashed web UI password |
| `~/.claudio/instances/<pid>.json` | Per-instance state for discovery (URL, token, sessions) |
| `~/.claudio/hot-reload-snapshot.json` | Layer C reload state |
| `~/.claudio/audit/<date>.jsonl` | Sanitized audit logs (gated by `--audit`) |
| `~/.claudio/logs/claudio.log` | Global log with rotation |
| `~/.claudio/captures/<ts>.jsonl` | TUI capture output (gated by `--tui-capture`) |
| `~/.claudio/call-logs/<date>-<sid>.jsonl` | Voice call transcripts |

Secrets (optional, for integrations):

| File | Used for |
|------|----------|
| `~/.secrets/twilio.env` | Voice calls + SMS notifications |
| `~/.secrets/gcp-service-account.json` | Voice call STT/TTS |
| `~/.secrets/discord.env` | Discord relay |
| `~/.secrets/ntfy.env`, `~/.secrets/vapi.env`, `~/.secrets/notifications.env` | Escalation ladder |
| `~/.secrets/anthropic.env` | Used by the `api` profile for an Anthropic-Key-based Claude session |

## Tests

558 tests across 43 files, organized per-module (`*.test.ts` colocated with source). Run `pnpm test`.

## Status

Alpha. Core architecture is stable; adding new plugins is cheap; the web UI, MCP server, daemon mode, and hot-reload are all load-tested. Known gaps:

- Layer D hot-swap spec'd (`specs/layer-d-hot-swap.md`), not implemented
- `checkpoint` MCP tool is stubbed
- No npm package yet
- Web UI has no native mobile nav (desktop + tablet only)

## License

MIT, see [LICENSE](LICENSE).

By [Ellyseum](https://github.com/ellyseum). This repository does not accept outside contributions; issues are welcome.
