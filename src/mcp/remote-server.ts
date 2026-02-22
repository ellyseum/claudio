#!/usr/bin/env node
/**
 * Claudio MCP Server — remote control for Claude Code sessions.
 *
 * Gives an outer Claude full control over inner Claude sessions running
 * inside Claudio's PTY wrapper. Think: Claudio is the remote, Claude is the TV.
 *
 * Tools:
 *   chat      — send prompt, get response (round-trip via live PTY)
 *   sessions  — list, create, kill sessions
 *   state     — read session state (mode, model, activity, tokens)
 *   model     — switch inner Claude's model
 *   mode      — switch permission mode
 *   reload    — restart session to pick up settings/plugin changes
 *
 * Discovery:
 *   1. CLAUDIO_URL + CLAUDIO_TOKEN env vars (baked in by injectMcpConfig)
 *   2. ~/.claudio/web-state.json + PID liveness check (external callers)
 *   3. Error with instructions
 */

import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

// ── Discovery ────────────────────────────────────────────────────────

interface ClaudioConnection {
  url: string;
  token: string;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function discover(): ClaudioConnection {
  // 1. Explicit env vars (baked in by injectMcpConfig) — always wins
  const envUrl = process.env.CLAUDIO_URL;
  const envToken = process.env.CLAUDIO_TOKEN;
  if (envUrl && envToken) {
    return { url: envUrl, token: envToken };
  }

  // 2. Per-instance files (sovereign instances)
  const instanceDir = join(homedir(), ".claudio", "instances");
  try {
    const files = readdirSync(instanceDir).filter(f => f.endsWith(".json"));
    for (const file of files) {
      try {
        const raw = readFileSync(join(instanceDir, file), "utf-8");
        const state = JSON.parse(raw);
        if (typeof state.url === "string" && typeof state.token === "string") {
          if (typeof state.pid === "number" && !isPidAlive(state.pid)) {
            try { unlinkSync(join(instanceDir, file)); } catch { /* ignore */ }
            continue;
          }
          return { url: state.url, token: state.token };
        }
      } catch { continue; }
    }
  } catch { /* dir doesn't exist yet */ }

  // 3. Legacy web-state.json (back-compat)
  const stateFile = join(homedir(), ".claudio", "web-state.json");
  try {
    const raw = readFileSync(stateFile, "utf-8");
    const state = JSON.parse(raw);
    const discoveredUrl = state.url;
    if (typeof discoveredUrl === "string" && typeof state.token === "string") {
      if (typeof state.pid === "number" && !isPidAlive(state.pid)) {
        throw new Error(
          `Claudio web server (PID ${state.pid}) is no longer running. ` +
          `Restart Claudio to get a new server.`
        );
      }
      return { url: discoveredUrl, token: state.token };
    }
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes("no longer running")) throw err;
  }

  throw new Error(
    "Claudio web server not found. The server starts automatically with Claudio.\n" +
    "If you're running this externally, set CLAUDIO_URL and CLAUDIO_TOKEN env vars."
  );
}

// ── HTTP client ──────────────────────────────────────────────────────

async function claudioFetch(
  path: string,
  options: { method?: string; body?: unknown; timeout?: number } = {},
): Promise<unknown> {
  const conn = discover();
  const url = `${conn.url}${path}`;
  const controller = new AbortController();
  const timeout = options.timeout ?? 30000;
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(url, {
      method: options.method ?? "GET",
      headers: {
        "Authorization": `Bearer ${conn.token}`,
        "Content-Type": "application/json",
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });

    const data = await res.json() as Record<string, unknown>;

    if (!res.ok) {
      const errMsg = typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
      throw new Error(errMsg);
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ── Tool handlers ────────────────────────────────────────────────────

async function handleChat(args: Record<string, unknown>) {
  const prompt = args.prompt as string;
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { isError: true, content: [{ type: "text" as const, text: "prompt is required" }] };
  }
  const session = (args.session as string) || "main";
  const timeout = typeof args.timeout === "number"
    ? Math.min(Math.max(args.timeout, 5), 600)
    : 120;

  try {
    const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/chat`, {
      method: "POST",
      body: { prompt, timeout },
      timeout: (timeout + 10) * 1000,
    });
    const response = (result as Record<string, unknown>).response as string;
    return { content: [{ type: "text" as const, text: response }] };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Chat failed";
    const isTimeout = msg.includes("Timeout") || msg.includes("abort");
    return {
      isError: true,
      content: [{ type: "text" as const, text: isTimeout ? `Timeout after ${timeout}s waiting for response` : msg }],
    };
  }
}

async function handleSessions(args: Record<string, unknown>) {
  const action = (args.action as string) || "list";

  switch (action) {
    case "list": {
      const result = await claudioFetch("/api/sessions");
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
    case "create": {
      const id = (args.id as string) || undefined;
      const profile = (args.profile as string) || undefined;
      const cwd = (args.cwd as string) || undefined;
      const result = await claudioFetch("/api/sessions", {
        method: "POST",
        body: { id, profile, cwd, activate: false },
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
    case "kill": {
      const id = args.id as string;
      if (!id) {
        return { isError: true, content: [{ type: "text" as const, text: "id is required for kill" }] };
      }
      await claudioFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      return { content: [{ type: "text" as const, text: `Session "${id}" killed` }] };
    }
    default:
      return { isError: true, content: [{ type: "text" as const, text: `Unknown action: ${action}. Use list, create, or kill.` }] };
  }
}

async function handleState(args: Record<string, unknown>) {
  const session = (args.session as string) || "main";
  try {
    const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/state`);
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  } catch (err: unknown) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed to get state" }],
    };
  }
}

async function handleModel(args: Record<string, unknown>) {
  const model = args.model as string;
  if (typeof model !== "string" || !model.trim()) {
    return { isError: true, content: [{ type: "text" as const, text: "model is required" }] };
  }
  const session = (args.session as string) || "main";
  try {
    await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/recipe/switch_model`, {
      method: "POST",
      body: { model },
    });
    return { content: [{ type: "text" as const, text: `Model switched to ${model}` }] };
  } catch (err: unknown) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed to switch model" }],
    };
  }
}

async function handleMode(args: Record<string, unknown>) {
  const mode = args.mode as string;
  const validModes = ["bypass", "accept-edits", "plan", "default"];
  if (!validModes.includes(mode)) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: `mode must be one of: ${validModes.join(", ")}` }],
    };
  }
  const session = (args.session as string) || "main";
  try {
    await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/recipe/switch_mode`, {
      method: "POST",
      body: { mode },
    });
    return { content: [{ type: "text" as const, text: `Permission mode switched to ${mode}` }] };
  } catch (err: unknown) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed to switch mode" }],
    };
  }
}

async function handleReload(args: Record<string, unknown>) {
  const prompt = typeof args.prompt === "string" ? args.prompt : undefined;
  const reason = typeof args.reason === "string" ? args.reason : "reload";
  const session = (args.session as string) || "main";

  try {
    const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/reload`, {
      method: "POST",
      body: { prompt, reason },
      timeout: 60000, // reload can take a while (kill + respawn + idle wait)
    });
    const resumeId = (result as Record<string, unknown>).resumeId as string;
    return {
      content: [{
        type: "text" as const,
        text: `Reloading session "${session}". Resume ID: ${resumeId}. ` +
          (prompt ? "Your continuation prompt has been submitted." : "No continuation prompt provided."),
      }],
    };
  } catch (err: unknown) {
    return {
      isError: true,
      content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Reload failed" }],
    };
  }
}

// ── MCP Server ───────────────────────────────────────────────────────

const server = new Server(
  { name: "claudio", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "chat",
      description:
        "Send a prompt to an inner Claude session and get its response. " +
        "This is a live PTY round-trip — the inner Claude has full tool access, " +
        "memory, and context. Use this for cross-Claude communication.",
      inputSchema: {
        type: "object" as const,
        properties: {
          prompt: { type: "string", description: "The prompt to send to inner Claude" },
          session: { type: "string", description: "Session ID (default: 'main')" },
          timeout: { type: "number", description: "Timeout in seconds (default: 120, max: 600)" },
        },
        required: ["prompt"],
      },
    },
    {
      name: "sessions",
      description:
        "Manage Claudio sessions. List running sessions, create new ones, or kill existing ones.",
      inputSchema: {
        type: "object" as const,
        properties: {
          action: {
            type: "string",
            enum: ["list", "create", "kill"],
            description: "Action to perform (default: 'list')",
          },
          id: { type: "string", description: "Session ID (for create/kill)" },
          profile: { type: "string", description: "Claudio profile (for create)" },
          cwd: { type: "string", description: "Working directory (for create)" },
        },
      },
    },
    {
      name: "state",
      description:
        "Get the current state of an inner Claude session — mode, model, activity, " +
        "blocking status, last message, token counts, and task list.",
      inputSchema: {
        type: "object" as const,
        properties: {
          session: { type: "string", description: "Session ID (default: 'main')" },
        },
      },
    },
    {
      name: "model",
      description: "Switch the inner Claude's model (e.g. 'opus', 'sonnet', 'haiku').",
      inputSchema: {
        type: "object" as const,
        properties: {
          model: { type: "string", description: "Model name to switch to" },
          session: { type: "string", description: "Session ID (default: 'main')" },
        },
        required: ["model"],
      },
    },
    {
      name: "mode",
      description: "Switch the inner Claude's permission mode.",
      inputSchema: {
        type: "object" as const,
        properties: {
          mode: {
            type: "string",
            enum: ["bypass", "accept-edits", "plan", "default"],
            description: "Permission mode to switch to",
          },
          session: { type: "string", description: "Session ID (default: 'main')" },
        },
        required: ["mode"],
      },
    },
    {
      name: "reload",
      description:
        "Restart your session to pick up settings, plugin, or CLAUDE.md changes. " +
        "Provide a continuation prompt so you know what to do after restart. " +
        "The session is killed and respawned with --resume, preserving conversation history.",
      inputSchema: {
        type: "object" as const,
        properties: {
          prompt: {
            type: "string",
            description: "Continuation prompt — what to do after reload (submitted automatically)",
          },
          reason: {
            type: "string",
            description: "Why the reload is needed (for logging)",
          },
          session: { type: "string", description: "Session ID (default: 'main')" },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args = {} } = request.params;

  try {
    switch (name) {
      case "chat":
        return await handleChat(args);
      case "sessions":
        return await handleSessions(args);
      case "state":
        return await handleState(args);
      case "model":
        return await handleModel(args);
      case "mode":
        return await handleMode(args);
      case "reload":
        return await handleReload(args);
      default:
        return {
          isError: true,
          content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
        };
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Internal error";
    return {
      isError: true,
      content: [{ type: "text" as const, text: msg }],
    };
  }
});

// ── Start ────────────────────────────────────────────────────────────

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`claudio MCP server error: ${err.message}\n`);
  process.exit(1);
});
