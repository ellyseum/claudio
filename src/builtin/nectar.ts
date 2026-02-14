/**
 * Nectar plugin — full, unredacted audit trail.
 *
 * Complements the existing audit plugin (operational, sanitized, capped)
 * with a complete compliance record (no truncation, no sanitization).
 *
 * Data sources:
 *   - Bridge handlers: UserPromptSubmit, PreToolUse, PostToolUse
 *   - Bus events: session.message, ebpf.event, workspace.diff, workspace.claim_blocked
 *
 * Writes to ~/.honeyb/projects/<slug>/audit/<date>.jsonl
 * Activated by --nectar flag.
 */

import { NectarClient } from "../nectar/client.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let client: NectarClient | null = null;
let ctx: PluginContext | null = null;

/** Last tool name from PreToolUse (correlate with PostToolUse) */
let lastToolName = "";

const plugin: ClaudioPlugin = {
  name: "nectar",
  description: "Full Audit Trail (Nectar)",

  // After session-parser and audit — we complement, not replace
  order: { priority: -18, after: ["session-parser", "audit"] },

  flags: [
    { name: "--nectar", type: "boolean", description: "Enable full audit trail (Nectar)", default: false },
    { name: "--nectar-dir", type: "string", description: "Custom audit output directory" },
  ],

  // ── Bridge handlers — capture prompts + tool calls from Claude Code hooks ──

  bridgeHandlers: {
    async UserPromptSubmit(req) {
      if (!client) return { exitCode: 0 };

      let prompt = "";
      if (req.input) {
        try {
          const parsed = JSON.parse(req.input);
          if (typeof parsed.prompt === "string") {
            prompt = parsed.prompt;
          }
        } catch {
          // Malformed input
        }
      }

      if (!prompt.trim()) return { exitCode: 0 };

      // New turn = new trace
      client.newTrace();

      const model = ctx?.bus.get("session.model") as string | undefined;
      const mode = ctx?.bus.get("session.mode") as string | undefined;
      client.recordPrompt(prompt, { model, mode });

      return { exitCode: 0 };
    },

    async PreToolUse(req) {
      if (!client) return { exitCode: 0 };

      const tool = req.tool ?? "unknown";
      lastToolName = tool;

      // Full args — no truncation, no sanitization (Nectar is the complete record)
      let args: Record<string, unknown> = {};
      if (req.input) {
        try {
          args = typeof req.input === "string" ? JSON.parse(req.input) : req.input as Record<string, unknown>;
        } catch {
          args = { raw: String(req.input) };
        }
      }

      client.recordToolArgs(tool, args);
      return { exitCode: 0 };
    },

    async PostToolUse(req) {
      if (!client) return { exitCode: 0 };

      const tool = req.tool ?? lastToolName ?? "unknown";

      let result: unknown;
      if (req.input) {
        try {
          const parsed = typeof req.input === "string" ? JSON.parse(req.input) : req.input;
          result = parsed;
        } catch {
          result = { raw: String(req.input) };
        }
      }

      client.recordToolResult(tool, result);
      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (!pluginCtx.flags["--nectar"]) return;

    ctx = pluginCtx;
    const dir = pluginCtx.flags["--nectar-dir"] as string | undefined;
    client = new NectarClient(dir || undefined);

    // Expose on bus for other plugins and web API
    ctx.bus.set("nectar.client", client);

    // ── Bus listeners ──

    // Claude's text responses
    ctx.bus.on("session.message", (data: unknown) => {
      if (!client) return;
      const message = data as string | undefined;
      if (message) client.recordResponse(message);
    });

    // eBPF network events (from Track 2)
    ctx.bus.on("ebpf.event", (data: unknown) => {
      if (!client) return;
      const event = data as Record<string, unknown>;
      client.recordNetwork(event);
    });

    // FUSE workspace file changes (from Track 1)
    ctx.bus.on("workspace.diff", (data: unknown) => {
      if (!client) return;
      const change = data as {
        path: string;
        action: "added" | "modified" | "deleted";
        diff?: string;
      };
      client.recordFileChange(change);
    });

    // ACP claim blocks (from Track 1 FUSE guard)
    ctx.bus.on("workspace.claim_blocked", (data: unknown) => {
      if (!client) return;
      const event = data as {
        path: string;
        agentId: string;
        claimHolder?: string;
      };
      client.recordClaimBlocked(event);
    });

    // Per-session messages (backgrounded sessions)
    const wireSessionMessages = () => {
      const manager = ctx?.bus.get("sessions.manager") as
        | import("../session.js").SessionManager
        | undefined;
      if (!manager) return false;
      manager.on("session-created", (session: import("../session.js").Session) => {
        ctx?.bus.on(`sessions.${session.id}.message`, (data: unknown) => {
          if (!client) return;
          const message = data as string | undefined;
          if (!message) return;
          if (manager.activeId !== session.id) {
            const prevSession = client.session;
            client.session = session.id;
            client.recordResponse(message);
            client.session = prevSession;
          }
        });
      });
      return true;
    };
    if (!wireSessionMessages()) {
      setTimeout(wireSessionMessages, 200);
    }
  },

  async destroy() {
    client = null;
    ctx = null;
    lastToolName = "";
  },
};

export default plugin;
