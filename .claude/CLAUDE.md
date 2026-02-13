<!-- claudorepo -->
# Claudio — Claude Code Instructions

**Claudio is Claude's cooler Spanish cousin.** A Node.js PTY wrapper that sits between the user and Claude Code, providing transparent I/O interception, custom hook points, and identity-based memory isolation. Claudio controls the horizontal. Claudio controls the vertical.

## What This Is

A CLI tool (`claudio` / `npx claudio`) that spawns `claude` over a PTY and transparently proxies all I/O. From the user's perspective, nothing changes — they're talking to Claude. But Claudio is watching the stream, firing hooks on pattern matches, injecting stdin when needed, and assembling filtered memory views based on identity.

## Architecture

```
User terminal
    ↕ stdin/stdout
claudio (node + node-pty)
    ↕ PTY pipe
claude CLI (unaware, normal session)
```

### Core Modules

| File | Purpose |
|------|---------|
| `src/pty.ts` | PTY spawn, I/O wiring, resize, signals |
| `src/hooks.ts` | Pattern-matched event engine, stdin injection, suppress/once |
| `src/identity.ts` | Memory firewall — assembles filtered views per identity |
| `src/config.ts` | Load hook configs from JS/MJS files |
| `src/cli.ts` | Entry point, arg parsing, wires everything together |

### Key Concepts

- **Hooks**: Regex patterns on the output stream. When matched, fire a handler that can log, inject stdin, or suppress output.
- **Identity**: `--as claudio` sets `CLAUDEIO_IDENTITY` env var. Memory assembly reads `.identities.json` and symlinks only visible namespace dirs into `_active/`.
- **Transparency**: Claude doesn't know it's wrapped. The PTY makes it think it's in a real terminal.

## Testing

```bash
node test-smoke.mjs         # One-shot PTY passthrough + hooks
node test-interactive.mjs   # Interactive bash, stdin injection round-trip
node test-identity.mjs      # Memory firewall assembly
```

## Project Paths

All projects live under `~/projects/`. When referring to a project by name, check there first.
