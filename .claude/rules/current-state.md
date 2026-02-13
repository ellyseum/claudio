# Current State — Cross-Session Coordination Ledger

**Read this BEFORE writing any code. Update it BEFORE and AFTER your session.**

## Project Status

- **Version**: 0.1.0 (pre-release, not yet published)
- **Build**: passing (`npm run build` → tsc → dist/)
- **Tests**: all 3 manual tests passing (smoke, interactive, identity)
- **Git**: initialized, main branch, **zero commits** — all files untracked
- **npm**: not published yet
- **GitHub**: no remote repo yet

## What Exists

```
src/
  cli.ts          — Entry point, arg parsing, raw mode, signals
  pty.ts          — ClaudeIO class (node-pty spawn, I/O, resize, kill)
  hooks.ts        — HookEngine (regex matching, stdin injection, suppress/once, 8KB buffer)
  identity.ts     — assembleMemory() (identity firewall, symlink assembly)
  config.ts       — Load hook configs from claudeio.config.mjs
  index.ts        — Public API exports
dist/             — Compiled JS (from tsc)
examples/
  claudeio.config.mjs  — Example hook config
test-smoke.mjs    — One-shot PTY + hook firing
test-interactive.mjs — Interactive bash + stdin injection
test-identity.mjs — Memory firewall assembly
```

## What Does NOT Exist Yet

- No git commits (initial commit hasn't been made)
- No GitHub remote
- No npm publish
- No formal test suite (just manual test scripts)
- No CI/CD
- No claudorepo init/add subcommands
- No built-in hook library
- No turtles test (Claude-wrapping-Claude)

## Follow-up Tasks (Priority Order)

1. **Initial commit + GitHub repo**: Make the first commit, create `ellyseum/claudio`, push
2. **Turtles test**: Spawn claudio wrapping `claude --model haiku`, verify round-trip. Needs PTY MCP plugin (Jocelyn was sourcing this)
3. **Claudorepo init**: `/claudio init` and `/claudio add` subcommands that scaffold claudorepo structure in any directory
4. **Hook library**: Built-in hooks for common patterns (git commit interception, test failure detection, context compression detection)
5. **npm publish**: Publish as `claudio` on npm

## Brain Surgery Status

Active and working. Claude's auto-memory (`~/.claude/projects/-home-jocel-projects-claudio/memory/`) is symlinked to `.context/memory/`. Same inode confirmed. Writing to memory lands in the project tree.

## Session Log

| Date | What Happened |
|------|--------------|
| 2026-02-12 | Initial build session — all source files, tests, project structure created. Brain surgery performed (patient zero). |
| 2026-02-12 | Memory housekeeping — ported brain surgery confirmation from vc, removed vc/honeybee specifics, added glossary to global CLAUDE.md. |
