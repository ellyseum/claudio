import { createServer, Server, Socket } from "node:net";
import { unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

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

  /** Start listening for hook connections */
  async start(): Promise<void> {
    // Clean up stale socket
    if (existsSync(this.socketPath)) {
      await unlink(this.socketPath);
    }

    return new Promise((resolve, reject) => {
      this.server = createServer((conn: Socket) => {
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

    conn.on("data", (chunk) => {
      data += chunk.toString();
    });

    conn.on("end", async () => {
      try {
        const req: HookRequest = JSON.parse(data);
        const handler = this.handlers.get(req.event) ?? this.defaultHandler;
        const resp = await handler(req);
        conn.end(JSON.stringify(resp));
      } catch (err) {
        // On error, allow by default (don't break Claude's flow)
        conn.end(JSON.stringify({ exitCode: 0 }));
      }
    });
  }
}

/**
 * Generate the claudio-hook bridge script content.
 * This script gets called by Claude's hook system and talks to claudio via the socket.
 */
export function generateBridgeScript(socketPath: string): string {
  return `#!/usr/bin/env bash
# claudio-hook bridge — called by Claude's hook system, talks to claudio via unix socket
# Usage: claudio-hook <event> [tool]
set -euo pipefail

EVENT="\${1:-unknown}"
TOOL="\${2:-}"
INPUT="\${CLAUDE_HOOK_INPUT:-}"

# Build JSON request
REQUEST="$(cat <<HOOKEOF
{"event":"$EVENT","tool":"$TOOL","input":$(echo "$INPUT" | jq -Rs .)}
HOOKEOF
)"

# Send to claudio socket, get response
RESPONSE="$(echo "$REQUEST" | socat - UNIX-CONNECT:${socketPath} 2>/dev/null)" || {
  # Socket not available — allow by default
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
