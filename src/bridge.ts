import path from "node:path";
import os from "node:os";

export interface HookRequest {
  /** Hook event type (e.g. "PreToolUse", "PostToolUse", "Notification") */
  event: string;
  /** Tool name if applicable */
  tool?: string;
  /** Raw hook input from Claude (JSON string from $CLAUDE_HOOK_INPUT) */
  input?: string;
  /** Session ID of the Claude instance that fired this hook */
  sessionId?: string;
}

export interface HookResponse {
  /** Exit code: 0 = allow, 2 = block */
  exitCode: number;
  /** Stdout sent back to Claude as context */
  output?: string;
}

export type BridgeHandler = (req: HookRequest) => Promise<HookResponse> | HookResponse;

/**
 * Pure handler dispatch — no server. Web server mounts this at POST /api/hooks/:event.
 * Replaces the old Unix socket HookBridge.
 */
export class HookRouter {
  private handlers = new Map<string, BridgeHandler>();
  private defaultHandler: BridgeHandler = () => ({ exitCode: 0 });

  /** Register a handler for a specific hook event */
  on(event: string, handler: BridgeHandler): void {
    this.handlers.set(event, handler);
  }

  /** Set the default handler for unregistered events */
  setDefault(handler: BridgeHandler): void {
    this.defaultHandler = handler;
  }

  /** Dispatch a hook request to the appropriate handler */
  async handleHook(event: string, body: HookRequest): Promise<HookResponse> {
    const handler = this.handlers.get(event) ?? this.defaultHandler;
    try {
      return await handler(body);
    } catch {
      // On error, allow by default (don't break Claude's flow)
      return { exitCode: 0 };
    }
  }
}

/** Stable path for the bridge script — lives permanently in ~/.claudio/ */
export const BRIDGE_SCRIPT_PATH = path.join(os.homedir(), ".claudio", "bridge.js");

/**
 * Generate the Node.js bridge script content.
 * Uses native fetch() — zero external deps (no socat, no curl, no jq).
 * Each claudio instance sets CLAUDIO_HOOK_URL + CLAUDIO_HOOK_TOKEN before
 * spawning Claude, so multiple instances work in parallel.
 */
export function generateBridgeScript(): string {
  return `#!/usr/bin/env node
// claudio bridge — called by Claude's hook system, talks to claudio via HTTP
// URL comes from $CLAUDIO_HOOK_URL (set per-instance by claudio)
// Usage: node bridge.js <event> [tool]

const [,, event = "unknown", tool = ""] = process.argv;
const url = process.env.CLAUDIO_HOOK_URL;
const token = process.env.CLAUDIO_HOOK_TOKEN || "";
const input = process.env.CLAUDE_HOOK_INPUT || "";
const sessionId = process.env.CLAUDIO_SESSION_ID || "";

// No URL means claudio isn't driving — allow silently
if (!url) process.exit(0);

(async () => {
  try {
    const res = await fetch(
      url + "/api/hooks/" + encodeURIComponent(event),
      {
        method: "POST",
        headers: {
          "Authorization": "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ event, tool, input, sessionId }),
        signal: AbortSignal.timeout(5000),
      },
    );
    const data = await res.json();
    const exitCode = typeof data.exitCode === "number" ? data.exitCode : 0;
    const output = typeof data.output === "string" ? data.output : "";
    if (output) {
      if (event === "SessionStart") {
        process.stdout.write(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "SessionStart",
            additionalContext: output,
          },
        }));
      } else {
        process.stdout.write(output);
      }
    }
    process.exitCode = exitCode;
  } catch {
    // Hook failure = allow silently
  }
})();
`;
}

/**
 * Ensure the stable bridge script exists at ~/.claudio/bridge.js.
 * Overwrites if present (idempotent — content is deterministic).
 */
export async function ensureBridgeScript(): Promise<string> {
  const { mkdir, writeFile, chmod } = await import("node:fs/promises");
  await mkdir(path.dirname(BRIDGE_SCRIPT_PATH), { recursive: true });
  await writeFile(BRIDGE_SCRIPT_PATH, generateBridgeScript());
  await chmod(BRIDGE_SCRIPT_PATH, 0o755);
  return BRIDGE_SCRIPT_PATH;
}
