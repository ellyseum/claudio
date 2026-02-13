import { createServer, Server, Socket } from "node:net";
import { unlink } from "node:fs/promises";
import { existsSync, appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const LOG_FILE = path.join(os.homedir(), ".claudio", "debug.log");

function debugLog(msg: string) {
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true });
    appendFileSync(LOG_FILE, `${new Date().toISOString()} [bridge] ${msg}\n`);
  } catch {}
}

export interface HookRequest {
  /** Hook event type (e.g. "PreToolUse", "PostToolUse", "Notification") */
  event: string;
  /** Tool name if applicable */
  tool?: string;
  /** Raw hook input from Claude (JSON string from $CLAUDE_HOOK_INPUT) */
  input?: string;
}

export interface HookResponse {
  /** Exit code: 0 = allow, 2 = block */
  exitCode: number;
  /** Stdout sent back to Claude as context */
  output?: string;
}

export type BridgeHandler = (req: HookRequest) => Promise<HookResponse> | HookResponse;

/**
 * Unix socket server that receives hook calls from the claudio-hook bridge script.
 * Claude's hooks fire `claudio-hook <event>`, which connects here for decisions.
 */
export class HookBridge {
  private server: Server | null = null;
  private handlers: Map<string, BridgeHandler> = new Map();
  private defaultHandler: BridgeHandler = () => ({ exitCode: 0 });
  private debug = false;
  readonly socketPath: string;

  constructor(pid?: number) {
    const id = pid ?? process.pid;
    this.socketPath = path.join(os.tmpdir(), `claudio-${id}.sock`);
  }

  /** Register a handler for a specific hook event */
  on(event: string, handler: BridgeHandler): void {
    this.handlers.set(event, handler);
  }

  /** Set the default handler for unregistered events */
  setDefault(handler: BridgeHandler): void {
    this.defaultHandler = handler;
  }

  /** Enable debug logging to ~/.claudio/debug.log */
  setDebug(enabled: boolean): void {
    this.debug = enabled;
  }

  /** Start listening for hook connections */
  async start(): Promise<void> {
    // Clean up stale socket
    if (existsSync(this.socketPath)) {
      await unlink(this.socketPath);
    }

    return new Promise((resolve, reject) => {
      this.server = createServer({ allowHalfOpen: true }, (conn: Socket) => {
        this.handleConnection(conn);
      });

      this.server.on("error", reject);
      this.server.listen(this.socketPath, () => resolve());
    });
  }

  /** Stop the socket server */
  async stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server) {
        this.server.close(() => {
          if (existsSync(this.socketPath)) {
            unlink(this.socketPath).then(resolve).catch(resolve);
          } else {
            resolve();
          }
        });
      } else {
        resolve();
      }
    });
  }

  private handleConnection(conn: Socket): void {
    let data = "";

    // Safety timeout — if client doesn't finish within 10s, allow and close
    const timeout = setTimeout(() => {
      conn.end(JSON.stringify({ exitCode: 0 }));
      conn.destroy();
    }, 10_000);

    conn.on("data", (chunk) => {
      data += chunk.toString();
      // Bound incoming data (1MB max)
      if (data.length > 1_048_576) {
        clearTimeout(timeout);
        conn.end(JSON.stringify({ exitCode: 0 }));
        conn.destroy();
      }
    });

    conn.on("end", async () => {
      clearTimeout(timeout);
      try {
        const req: HookRequest = JSON.parse(data);
        if (this.debug) {
          debugLog(`← ${req.event}${req.tool ? ` tool=${req.tool}` : ""} input=${(req.input ?? "").length}b`);
        }
        const handler = this.handlers.get(req.event) ?? this.defaultHandler;
        const resp = await handler(req);
        if (this.debug) {
          debugLog(`→ ${req.event} exit=${resp.exitCode}${resp.output ? ` out=${resp.output.length}b` : ""}`);
        }
        conn.end(JSON.stringify(resp));
      } catch {
        // On error, allow by default (don't break Claude's flow)
        conn.end(JSON.stringify({ exitCode: 0 }));
      }
    });
  }
}

/** Stable path for the bridge script — lives permanently in ~/.claudio/ */
export const BRIDGE_SCRIPT_PATH = path.join(os.homedir(), ".claudio", "bridge.sh");

/**
 * Generate the claudio-hook bridge script content.
 * Uses $CLAUDIO_SOCKET env var for the socket path — each claudio instance
 * sets this before spawning Claude, so multiple instances work in parallel.
 */
export function generateBridgeScript(): string {
  return `#!/usr/bin/env bash
# claudio bridge — called by Claude's hook system, talks to claudio via unix socket
# Socket path comes from $CLAUDIO_SOCKET (set per-instance by claudio)
# Usage: bridge.sh <event> [tool]

EVENT="\${1:-unknown}"
TOOL="\${2:-}"
INPUT="\${CLAUDE_HOOK_INPUT:-}"
SOCKET="\${CLAUDIO_SOCKET:-}"

# No socket means claudio isn't driving — allow silently
if [ -z "$SOCKET" ] || [ ! -S "$SOCKET" ]; then
  exit 0
fi

# Build JSON request
REQUEST="$(cat <<HOOKEOF
{"event":"$EVENT","tool":"$TOOL","input":$(echo "$INPUT" | jq -Rs .)}
HOOKEOF
)"

# Send to claudio socket, get response (5s timeout prevents hanging Claude's pipeline)
RESPONSE="$(echo "$REQUEST" | socat -t5 - UNIX-CONNECT:"$SOCKET" 2>/dev/null)" || {
  # Socket not available or timeout — allow by default
  exit 0
}

# Parse response
EXIT_CODE="$(echo "$RESPONSE" | jq -r '.exitCode // 0')"
OUTPUT="$(echo "$RESPONSE" | jq -r '.output // empty')"

# Send output back to Claude as context
if [ -n "$OUTPUT" ]; then
  echo "$OUTPUT"
fi

exit "$EXIT_CODE"
`;
}

/**
 * Ensure the stable bridge script exists at ~/.claudio/bridge.sh.
 * Overwrites if present (idempotent — content is deterministic).
 */
export async function ensureBridgeScript(): Promise<string> {
  const { mkdir, writeFile, chmod } = await import("node:fs/promises");
  await mkdir(path.dirname(BRIDGE_SCRIPT_PATH), { recursive: true });
  await writeFile(BRIDGE_SCRIPT_PATH, generateBridgeScript());
  await chmod(BRIDGE_SCRIPT_PATH, 0o755);
  return BRIDGE_SCRIPT_PATH;
}
