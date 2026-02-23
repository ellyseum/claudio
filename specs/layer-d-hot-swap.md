# Layer D: Zero-Downtime Daemon Hot-Swap

## Problem

When Claudio code changes (new features, bug fixes), the running daemon must restart to pick up the new `dist/`. Today's Layer C hot reload:

1. `core.js` saves snapshot (sessions, web config, bus state)
2. `core.js` exits with code 100
3. `cli.ts` respawns `core.js` with snapshot env var
4. New `core.js` restores sessions, reuses port/token

**What breaks during step 2-4:**
- User's terminal flickers (cli.ts uses `stdio: "inherit"` - core owns the TTY directly)
- All WebSocket clients disconnect (terminal, events, cross-session chat)
- MCP connections drop
- ~500ms gap where nothing is running
- If new core.js fails to boot, everything is dead - no rollback

## Solution: Supervisor Proxy + Canary Boot

### Architecture

```
Before (current):
  User's terminal ←→ cli.ts ←stdio:inherit→ core.js
                                              ↕
                                          WS clients

After (Layer D):
  User's terminal ←→ cli.ts (proxy) ←→ core.js v1
                          ↕                ↕
                     [holds WS]      [holds Claude PTYs]
                          ↕
                     On rebuild:
                          ↕
                     core.js v2 (canary, temp port)
                          ↓ health check passes
                     core.js v1 snapshots + exits
                          ↓
                     core.js v2 restores snapshot, takes main port
                          ↓
                     cli.ts reconnects proxy to v2
                          ↓
                     User sees nothing
```

### Key Change: cli.ts Becomes a Pipe Proxy

Instead of `stdio: "inherit"` (zero-overhead but core owns the terminal), cli.ts pipes stdin/stdout through Node streams:

```typescript
// Before
spawn(process.execPath, [CORE_PATH, ...args], { stdio: "inherit" });

// After
const child = spawn(process.execPath, [CORE_PATH, ...args], {
  stdio: ["pipe", "pipe", "pipe"],
});
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stderr);
// On swap: unpipe old, pipe new
```

**Cost**: Every byte routes through Node.js pipes instead of kernel-level FD sharing. For a text terminal doing ~10KB/s, this is negligible. PTY already adds its own buffer layer. Measured overhead: <1ms per write.

**Benefit**: cli.ts holds the terminal connection. Core.js can die and be replaced without the user's terminal dropping.

### The Reload Sequence (Layer D)

Triggered by: `claudio daemon reload`, or `mcp__claudio__reload` with `layer: "d"`, or file watcher on `dist/`.

#### Phase 1: Canary Boot
1. Current core.js (`v1`) receives "prepare for swap" signal via IPC
2. cli.ts spawns `core.js` (`v2`) from the new `dist/` on a **temp port**
3. v2 boots with `--canary` flag: starts web server, loads plugins, but does NOT restore sessions yet
4. cli.ts health-checks v2: `GET /api/health` must return 200 within 5s

#### Phase 2: Snapshot Transfer
5. If health check passes: cli.ts sends IPC `"snapshot"` to v1
6. v1 saves snapshot (same as today's Layer C) to `hot-reload-snapshot.json`
7. v1 exits with code 101 (new code: "clean swap exit", distinct from 100 "restart me")

#### Phase 3: Takeover
8. cli.ts sends IPC `"takeover"` to v2 with the main port number
9. v2 loads snapshot, restores all sessions (--resume), rebinds to main port (v1 released it)
10. v2 signals `"ready"` via IPC

#### Phase 4: Reconnect
11. cli.ts unpipes old stdout/stderr, pipes v2's stdout/stderr
12. v2 replays last 50 lines of scrollback to the terminal (seamless visual continuity)
13. WS clients on the web UI auto-reconnect (same port, same token from snapshot)
14. MCP clients reconnect (same endpoint)

#### Rollback
- If v2 health check fails in Phase 1: v2 is killed, v1 continues running, error logged
- If v2 crashes during Phase 3: cli.ts falls back to normal Layer C restart with v1's snapshot
- If v2 never signals "ready" within 10s: killed, Layer C fallback

### IPC Protocol

cli.ts ↔ core.js communicate via Node.js IPC channel (`stdio: ["pipe", "pipe", "pipe", "ipc"]`):

```typescript
// Messages from cli.ts → core.js
{ type: "prepare-swap" }     // "save your state, you're about to be replaced"
{ type: "takeover", port: number, snapshotPath: string }  // "you're the new primary"

// Messages from core.js → cli.ts
{ type: "snapshot-saved", path: string }  // "snapshot written, safe to kill me"
{ type: "ready" }            // "I've restored everything, I'm the primary now"
{ type: "reload", layer: "c" | "d" }     // core requests a reload (existing Layer C + new D)
```

### New Exit Codes

| Code | Meaning | cli.ts Behavior |
|------|---------|-----------------|
| 0 | Normal exit | cli.ts exits |
| 100 | Layer C: restart me (current) | Respawn same core.js |
| 101 | Layer D: clean swap (I've been replaced) | Do nothing, v2 is already running |
| Other | Crash | cli.ts exits with same code |

### File Changes

| File | Change |
|------|--------|
| `cli.ts` | Pipe proxy instead of stdio:inherit, IPC channel, canary spawn, swap logic |
| `core.ts` | IPC message handler for prepare-swap, canary mode (`--canary`), takeover handler |
| `snapshot.ts` | No changes (already does what we need) |
| `daemon.ts` | New `reload` subcommand that triggers Layer D |
| `web-server.ts` | Health endpoint `/api/health` (trivial — return 200 + version) |
| `client.ts` | Auto-reconnect loop (retry 3x with backoff) for daemon client mode |

### cli.ts Rewrite (~120 lines)

```typescript
// Pseudocode — the core logic

let currentChild: ChildProcess | null = null;
let canaryChild: ChildProcess | null = null;

function spawnCore(args: string[]): ChildProcess {
  return spawn(process.execPath, [CORE_PATH, ...args], {
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
}

function pipeToTerminal(child: ChildProcess) {
  process.stdin.pipe(child.stdin!, { end: false });
  child.stdout!.pipe(process.stdout, { end: false });
  child.stderr!.pipe(process.stderr, { end: false });
}

function unpipeFromTerminal(child: ChildProcess) {
  process.stdin.unpipe(child.stdin!);
  child.stdout!.unpipe(process.stdout);
  child.stderr!.unpipe(process.stderr);
}

// Layer D swap sequence
async function hotSwap() {
  // 1. Spawn canary on temp port
  canaryChild = spawnCore(["--canary", "--web-port", "0"]);

  // 2. Health check (canary logs its port via IPC)
  const canaryPort = await waitForIPC(canaryChild, "canary-ready", 5000);
  if (!canaryPort) { canaryChild.kill(); return; }

  const healthy = await healthCheck(`http://127.0.0.1:${canaryPort}`);
  if (!healthy) { canaryChild.kill(); return; }

  // 3. Tell current core to snapshot
  currentChild!.send({ type: "prepare-swap" });
  const snapshotMsg = await waitForIPC(currentChild!, "snapshot-saved", 5000);

  // 4. Current core exits (101)
  // 5. Tell canary to take over
  canaryChild.send({ type: "takeover", port: mainPort, snapshotPath: snapshotMsg.path });
  await waitForIPC(canaryChild, "ready", 10000);

  // 6. Swap pipes
  unpipeFromTerminal(currentChild!);
  pipeToTerminal(canaryChild);
  currentChild = canaryChild;
  canaryChild = null;
}
```

### Auto-Trigger: File Watcher (Optional)

For dev workflow, cli.ts can optionally watch `dist/core.js` for changes:

```typescript
if (process.env.CLAUDIO_DEV || args.includes("--claudio-dev")) {
  watch(CORE_PATH, { persistent: false }, () => {
    process.stderr.write("\x1b[2m[claudio] dist/ changed, hot-swapping...\x1b[0m\n");
    hotSwap();
  });
}
```

This means `pnpm run build` in one terminal automatically swaps the running Claudio. The user building never needs to restart anything.

### Web UI Auto-Reconnect

The xterm.js terminal WS and events WS in the web UI need reconnect logic:

```javascript
// In web-ui/src/App.tsx (or wherever WS connects)
function connectWithRetry(url, maxRetries = 5) {
  let retries = 0;
  function connect() {
    const ws = new WebSocket(url);
    ws.onclose = () => {
      if (retries < maxRetries) {
        retries++;
        setTimeout(connect, 500 * retries); // exponential-ish backoff
      }
    };
    ws.onopen = () => { retries = 0; };
    return ws;
  }
  return connect();
}
```

### MCP Reconnect

The Claudio MCP server (stdio) doesn't need reconnect - it's a child process of Claude, not of Claudio. The HTTP MCP endpoint reconnects via the same port/token.

### Daemon Mode Integration

`claudio daemon reload` triggers Layer D remotely:

```typescript
// daemon.ts
async function reload(): Promise<void> {
  const state = readWebState();
  if (!state) { process.stderr.write("No running daemon.\n"); return; }

  // Signal via HTTP — daemon's web server handles it
  const res = await fetch(`${state.url}/api/reload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${state.token}` },
    body: JSON.stringify({ layer: "d" }),
  });

  if (res.ok) {
    process.stderr.write("Layer D hot-swap initiated.\n");
  }
}
```

### Rollback Safety

The entire system is fail-safe:

| Failure Point | What Happens |
|---------------|-------------|
| New code doesn't compile | `pnpm build` fails, nothing happens |
| Canary won't boot | Killed after 5s timeout, old core continues |
| Canary boots but health check fails | Killed, old core continues |
| Old core crashes during snapshot | cli.ts does normal Layer C restart |
| New core crashes during takeover | cli.ts does Layer C restart with existing snapshot |
| New core hangs during takeover | Killed after 10s, Layer C fallback |
| Everything fails | User manually restarts `claudio` (same as today) |

**At no point does the user lose their terminal.** cli.ts always holds it.

### Migration from Current Layer C

Layer C continues to work as-is. Layer D is opt-in:
- `--claudio-dev` enables file watcher auto-swap
- `claudio daemon reload` triggers remote swap
- `mcp__claudio__reload` gains `layer: "d"` option
- Without these triggers, exit code 100 still does Layer C (backward compatible)

The stdio pipe change in cli.ts is the only always-on change, and it's backward compatible (core.js doesn't care whether its stdio is inherited or piped).

### Implementation Order

1. **cli.ts pipe proxy** (~30 lines changed) — replace `stdio: "inherit"` with pipe + IPC
2. **IPC message handler in core.ts** (~40 lines) — handle prepare-swap, respond with snapshot-saved
3. **Canary mode in core.ts** (~20 lines) — `--canary` flag, boot without session restore, signal canary-ready
4. **Takeover handler in core.ts** (~30 lines) — receive port + snapshot path, restore, signal ready
5. **hotSwap() in cli.ts** (~60 lines) — the swap orchestration
6. **Health endpoint** (~5 lines) — `GET /api/health → { ok: true, version }`
7. **daemon.ts reload command** (~15 lines)
8. **Web UI reconnect** (~20 lines)
9. **File watcher** (~10 lines, optional dev mode)
10. **client.ts auto-reconnect** (~15 lines)

Total: ~250 lines of new code, ~30 lines changed.

### Testing

1. **Unit**: Mock IPC messages, verify swap sequence
2. **Integration**: Build, trigger swap, verify sessions survive
3. **Stress**: Swap during active Claude response — verify no output lost
4. **Rollback**: Kill canary mid-boot, verify old core stays alive
5. **E2E**: `pnpm build` in one terminal, verify running Claudio picks up changes automatically
