/**
 * HTTP-based MCP server for Claudio.
 *
 * Mounts on the existing web server at /mcp using StreamableHTTPServerTransport.
 * Replaces the per-session stdio remote-server.js approach.
 *
 * Benefits:
 *   - Survives hot reload (same port, Claude reconnects)
 *   - Survives --resume (HTTP, not stdio pipe)
 *   - One server, not N per session
 *   - No orphan processes
 *
 * Tool handlers call back to the web API via claudioFetch() — same as before
 * but now in-process instead of a subprocess.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

// ── Types ─────────────────────────────────────────────────────────────

export interface McpServerConfig {
  /** Base URL for web API calls (e.g., "https://localhost:3101") */
  baseUrl: string;
  /** Auth token for web API */
  authToken: string;
}

// ── HTTP client (calls our own web API) ───────────────────────────────

function createFetcher(config: McpServerConfig) {
  return async function claudioFetch(
    path: string,
    options: { method?: string; body?: unknown; timeout?: number } = {},
  ): Promise<unknown> {
    const url = `${config.baseUrl}${path}`;
    const controller = new AbortController();
    const timeout = options.timeout ?? 30000;
    const timer = setTimeout(() => controller.abort(), timeout);

    try {
      const res = await fetch(url, {
        method: options.method ?? "GET",
        headers: {
          Authorization: `Bearer ${config.authToken}`,
          "Content-Type": "application/json",
        },
        body: options.body ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });

      const data = (await res.json()) as Record<string, unknown>;
      if (!res.ok) {
        const errMsg = typeof data.error === "string" ? data.error : `HTTP ${res.status}`;
        throw new Error(errMsg);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  };
}

// ── Tool definitions ──────────────────────────────────────────────────

const TOOLS = [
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
        from: { type: "string", description: "Your session ID (for cross-session message tagging)" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "sessions",
    description: "Manage Claudio sessions. List running sessions, create new ones, or kill existing ones.",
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
        prompt: { type: "string", description: "Continuation prompt — what to do after reload (submitted automatically)" },
        reason: { type: "string", description: "Why the reload is needed (for logging)" },
        session: { type: "string", description: "Session ID (default: 'main')" },
      },
    },
  },
  {
    name: "call",
    description:
      "Make an outbound phone call for a live voice conversation. " +
      "Use when you need real-time voice input, want to ask a question, " +
      "or need to notify the user about something important. " +
      "Requires --voice-call flag on Claudio daemon.",
    inputSchema: {
      type: "object" as const,
      properties: {
        message: {
          type: "string",
          description: "What to say when the call connects (greeting/question)",
        },
        to: {
          type: "string",
          description: "Phone number to call (default: configured number from secrets)",
        },
        session: {
          type: "string",
          description: "Which Claude session is calling (default: caller's session)",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "speak",
    description:
      "Speak text through an active voice call via TTS. " +
      "Use this to respond during a live phone conversation. " +
      "The text will be synthesized and played through the phone speaker.",
    inputSchema: {
      type: "object" as const,
      properties: {
        text: {
          type: "string",
          description: "The text to speak aloud through the phone",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "interrupt",
    description:
      "Interrupt a Claude session by sending Escape repeatedly until the session becomes idle. " +
      "Use this to stop a session that is mid-response (e.g., before checkpointing). " +
      "Sends up to 5 Escape keys with 500ms gaps, waiting for the 'interrupted' prompt.",
    inputSchema: {
      type: "object" as const,
      properties: {
        session: { type: "string", description: "Session ID to interrupt (default: 'main')" },
      },
    },
  },
  {
    name: "checkpoint",
    description:
      "Save current session state to the vector store for later retrieval. " +
      "Costs ~0 context tokens — all processing happens externally in Claudio. " +
      "After checkpoint completes, run /clear to reset context. " +
      "The next session start will auto-inject relevant context from the checkpoint.",
    inputSchema: {
      type: "object" as const,
      properties: {
        session: { type: "string", description: "Session ID to checkpoint (default: caller's session)" },
        summary: { type: "string", description: "Optional manual summary of current work state" },
      },
    },
  },
];

// ── Tool handler dispatch ─────────────────────────────────────────────

function createToolHandler(claudioFetch: ReturnType<typeof createFetcher>) {
  return async function handleTool(name: string, args: Record<string, unknown>) {
    switch (name) {
      case "chat": {
        const prompt = args.prompt as string;
        if (typeof prompt !== "string" || !prompt.trim()) {
          return { isError: true, content: [{ type: "text" as const, text: "prompt is required" }] };
        }
        const session = (args.session as string) || "main";
        const from = typeof args.from === "string" ? args.from : undefined;
        try {
          const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/chat`, {
            method: "POST",
            body: { prompt, from },
            timeout: 15000, // delivery should be fast — no response wait
          }) as Record<string, unknown>;
          const delivered = result.delivered ? "Message delivered" : "Delivery uncertain";
          return { content: [{ type: "text" as const, text: `${delivered} to session "${session}". The other Claude will process it asynchronously — use mcp__claudio__chat to check back or wait for them to message you.` }] };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Chat failed";
          return {
            isError: true,
            content: [{ type: "text" as const, text: `Failed to deliver message: ${msg}` }],
          };
        }
      }

      case "sessions": {
        const action = (args.action as string) || "list";
        switch (action) {
          case "list": {
            const result = await claudioFetch("/api/sessions");
            return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
          }
          case "create": {
            const result = await claudioFetch("/api/sessions", {
              method: "POST",
              body: { id: args.id, profile: args.profile, cwd: args.cwd, activate: false, headless: args.headless },
            });
            return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
          }
          case "kill": {
            if (!args.id) return { isError: true, content: [{ type: "text" as const, text: "id is required for kill" }] };
            await claudioFetch(`/api/sessions/${encodeURIComponent(args.id as string)}`, { method: "DELETE" });
            return { content: [{ type: "text" as const, text: `Session "${args.id}" killed` }] };
          }
          default:
            return { isError: true, content: [{ type: "text" as const, text: `Unknown action: ${action}` }] };
        }
      }

      case "state": {
        const session = (args.session as string) || "main";
        try {
          const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/state`);
          return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err: unknown) {
          return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed" }] };
        }
      }

      case "model": {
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
          return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed" }] };
        }
      }

      case "mode": {
        const mode = args.mode as string;
        const valid = ["bypass", "accept-edits", "plan", "default"];
        if (!valid.includes(mode)) {
          return { isError: true, content: [{ type: "text" as const, text: `mode must be one of: ${valid.join(", ")}` }] };
        }
        const session = (args.session as string) || "main";
        try {
          await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/recipe/switch_mode`, {
            method: "POST",
            body: { mode },
          });
          return { content: [{ type: "text" as const, text: `Permission mode switched to ${mode}` }] };
        } catch (err: unknown) {
          return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Failed" }] };
        }
      }

      case "reload": {
        const session = (args.session as string) || "main";
        try {
          const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/reload`, {
            method: "POST",
            body: { prompt: args.prompt, reason: args.reason ?? "reload" },
            timeout: 60000,
          });
          const resumeId = (result as Record<string, unknown>).resumeId as string;
          return {
            content: [{
              type: "text" as const,
              text: `Reloading session "${session}". Resume ID: ${resumeId}. ` +
                (args.prompt ? "Continuation prompt submitted." : "No continuation prompt."),
            }],
          };
        } catch (err: unknown) {
          return { isError: true, content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Reload failed" }] };
        }
      }

      case "call": {
        const message = args.message as string;
        if (typeof message !== "string" || !message.trim()) {
          return { isError: true, content: [{ type: "text" as const, text: "message is required" }] };
        }
        try {
          await claudioFetch("/api/voice/call", {
            method: "POST",
            body: {
              message,
              to: typeof args.to === "string" ? args.to : undefined,
              session: typeof args.session === "string" ? args.session : undefined,
            },
          });
          return { content: [{ type: "text" as const, text: "Call initiated. You'll hear the other party's responses via voice.transcript events on the bus." }] };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Call failed";
          return { isError: true, content: [{ type: "text" as const, text: `Failed to initiate call: ${msg}` }] };
        }
      }

      case "speak": {
        const text = args.text as string;
        if (typeof text !== "string" || !text.trim()) {
          return { isError: true, content: [{ type: "text" as const, text: "text is required" }] };
        }
        try {
          await claudioFetch("/api/voice/speak", {
            method: "POST",
            body: { text },
          });
          return { content: [{ type: "text" as const, text: "Spoken." }] };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Speak failed";
          return { isError: true, content: [{ type: "text" as const, text: `Failed to speak: ${msg}` }] };
        }
      }

      case "interrupt": {
        const session = (args.session as string) || "main";
        try {
          const result = await claudioFetch(`/api/sessions/${encodeURIComponent(session)}/recipe/interrupt`, {
            method: "POST",
            timeout: 10000,
          });
          const ok = (result as Record<string, unknown>).ok;
          return {
            content: [{
              type: "text" as const,
              text: ok
                ? `Session "${session}" interrupted. It should now be idle.`
                : `Interrupt sent to "${session}" but session may not have stopped. Check state.`,
            }],
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Interrupt failed";
          return { isError: true, content: [{ type: "text" as const, text: `Failed to interrupt: ${msg}` }] };
        }
      }

      case "checkpoint": {
        // Phase 2: Full implementation will read conversation JSONL, chunk, embed,
        // summarize via Ollama, and store in vector DB. For now, return a helpful
        // message indicating the tool is registered but not yet wired.
        return {
          content: [{
            type: "text" as const,
            text: "Checkpoint tool registered but not yet implemented (Phase 2). " +
              "For now, manually save important context to memory files before /clear.",
          }],
        };
      }

      default:
        return { isError: true, content: [{ type: "text" as const, text: `Unknown tool: ${name}` }] };
    }
  };
}

// ── MCP Server setup ──────────────────────────────────────────────────

/** Active transports by MCP session ID */
const transports = new Map<string, StreamableHTTPServerTransport>();

function createMcpServer(config: McpServerConfig): Server {
  const claudioFetch = createFetcher(config);
  const handleTool = createToolHandler(claudioFetch);

  const server = new Server(
    { name: "claudio", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    try {
      return await handleTool(name, args);
    } catch (err: unknown) {
      return {
        isError: true,
        content: [{ type: "text" as const, text: err instanceof Error ? err.message : "Internal error" }],
      };
    }
  });

  return server;
}

/**
 * Handle an MCP HTTP request (POST, GET, or DELETE to /mcp).
 *
 * Call this from the web server's request handler for pathname === "/mcp".
 * Auth should already be validated by the caller.
 */
export async function handleMcpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: McpServerConfig,
  parsedBody?: unknown,
): Promise<void> {
  const method = req.method ?? "GET";

  try {
    if (method === "POST") {
      // Check for existing session
      const sessionId = req.headers["mcp-session-id"] as string | undefined;

      if (sessionId && transports.has(sessionId)) {
        const transport = transports.get(sessionId)!;
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (!sessionId && isInitializeRequest(parsedBody)) {
        // New MCP session
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            transports.set(sid, transport);
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) transports.delete(sid);
        };

        const server = createMcpServer(config);
        await server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Invalid request
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Bad Request: No valid session ID" },
        id: null,
      }));
      return;
    }

    if (method === "GET" || method === "DELETE") {
      const sessionId = req.headers["mcp-session-id"] as string | undefined;
      if (!sessionId || !transports.has(sessionId)) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid or missing session ID");
        return;
      }
      const transport = transports.get(sessionId)!;
      await transport.handleRequest(req, res);
      return;
    }

    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("Method not allowed");
  } catch (err: unknown) {
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      }));
    }
  }
}

/** Close all active MCP transports (call on shutdown) */
export async function closeMcpTransports(): Promise<void> {
  for (const [sid, transport] of transports) {
    try {
      await transport.close();
    } catch {
      // Best effort
    }
    transports.delete(sid);
  }
}
