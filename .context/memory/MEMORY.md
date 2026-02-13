# Claudio Project Memory

## What Is Claudio

Node.js PTY wrapper for Claude Code. Spawns `claude` over `node-pty`, transparent I/O passthrough, regex-based hook engine, identity-based memory firewall. npm package: `claudio`. CLI command: `claudio`.

**The concept**: Claudio sits OUTSIDE Claude's sandbox. Plugins/hooks/CLAUDE.md run inside Anthropic's ecosystem. Claudio wraps the whole thing — controls what Claude sees (input) and what comes out (output). Claude is the TV, Claudio is the remote.

**Personality**: Claude's cooler Spanish cousin. When wrapping a session, Claudio can introduce himself, present the projects he manages, and offer cross-project coordination.

## Core Architecture

- `src/pty.ts` — ClaudeIO class wrapping node-pty. Spawn, write, resize, kill, exit handling.
- `src/hooks.ts` — HookEngine with regex pattern matching on output stream. Features: stdin injection via `write` callback, `suppress` (hide matched output), `once` (auto-remove after first match), rolling 8KB buffer for multi-chunk patterns.
- `src/identity.ts` — `assembleMemory()` builds filtered memory view per identity. Reads `.identities.json`, symlinks visible namespace dirs into `_active/`.
- `src/config.ts` — Loads hook configs from `claudeio.config.mjs` (or `.claudeio.mjs`). Supports default export as array, function, or `{hooks: [...]}`.
- `src/cli.ts` — Entry point. Flags: `--as <identity>`, `--hooks <path>`. All other args passed through to claude. Wires stdin→PTY→hooks→stdout. Handles raw mode, resize, signals.
- `src/index.ts` — Public API exports for programmatic use.

## Identity / Memory Firewall

Memory layout in `.context/memory/`:
```
MEMORY.md              ← shared root, always visible
.identities.json       ← maps identity → visible namespaces
shared/                ← visible to all identities
claude/                ← only identity=claude (or those whose "sees" includes "claude")
claudio/               ← only identity=claudio
_active/               ← assembled view (symlinks only), brain-surgery points here
```

Config example:
```json
{ "claude": { "sees": ["shared", "claude"] },
  "claudio": { "sees": ["shared", "claudio", "claude"] } }
```

Claudio sees everything. Claude sees shared + own. The firewall is just: files not symlinked into `_active/` don't exist from Claude's perspective.

## Build & Test

```bash
npm run build              # tsc → dist/
node test-smoke.mjs        # one-shot PTY + hook firing ✓
node test-interactive.mjs  # interactive bash + stdin injection round-trip ✓
node test-identity.mjs     # memory firewall assembly ✓
```

All three tests passing as of initial build (2026-02-12).

## Brain Surgery — Patient Zero

Claudio was the first project to have brain surgery performed on it. The operation was a confirmed success: Claude had zero awareness that memory was externalized — continued operating completely normally with the symlinked memory directory (`~/.claude/projects/.../memory/` → `.context/memory/`). Had to be explicitly told his brain was in a jar before he even noticed. Full transplant, no rejection, no side effects.

## Origin Story

Born 2026-02-12 from the "claudorepo" concept. Started as a plugin idea for managing multi-repo projects. Evolved into a PTY wrapper when we realized:
- Plugins run INSIDE Claude's sandbox (Anthropic's rules)
- A PTY wrapper runs OUTSIDE — controls the I/O, not subject to Anthropic's hook limitations
- "Hooks Anthropic doesn't expose" was the killer requirement
- Brain surgery gave portable memory, claudio gives the control plane
