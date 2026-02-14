/**
 * Audit plugin — comprehensive logging of everything Claude does.
 *
 * Captures per turn:
 *   - Prompt submission (manual, recipe, clio, ralph, api)
 *   - Every tool call (Bash, Edit, Write, Read, etc.) with args
 *   - Every tool result with output preview
 *   - Claude's text messages
 *   - Turn completion summary (duration, tokens, tool count)
 *
 * Uses bridge handlers (PreToolUse/PostToolUse) for tool call capture —
 * these fire on the actual Claude Code hook events, so we see exactly
 * what Claude is doing regardless of whether it shows in PTY output.
 *
 * Activated by --audit flag. Writes to ~/.claudio/audit/<date>.jsonl.
 */

import { AuditLogger } from "../audit.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let logger: AuditLogger | null = null;
let ctx: PluginContext | null = null;

/** Track whether we're between prompt submission and idle */
let awaitingResponse = false;
/** Last tool name seen in PreToolUse (for correlating with PostToolUse) */
let lastToolName = "";

const plugin: ClaudioPlugin = {
  name: "audit",
  description: "Prompt Audit Log",

  // After session-parser (needs parsed state), after recipe-runner (needs recipe events)
  order: { priority: -20, after: ["session-parser", "recipe-runner"] },

  flags: [
    { name: "--audit", type: "boolean", description: "Enable prompt audit logging", default: false },
    { name: "--audit-dir", type: "string", description: "Audit log directory (default: ~/.claudio/audit)" },
  ],

  // ── Bridge handlers — capture prompts + tool calls from Claude Code hooks ──

  bridgeHandlers: {
    async UserPromptSubmit(req) {
      if (!logger) return { exitCode: 0 };

      // Extract prompt text from hook input
      let prompt = "";
      if (req.input) {
        try {
          const parsed = JSON.parse(req.input);
          if (typeof parsed.prompt === "string") {
            prompt = parsed.prompt;
          }
        } catch {
          // Malformed — fall through with empty prompt
        }
      }

      if (!prompt.trim()) return { exitCode: 0 };

      // Use pending source from bus listeners (ralph/clio/recipe), or default to manual
      const source = logger.pendingSource ?? "manual";
      logger.pendingSource = null;

      const model = ctx?.bus.get("session.model") as string | undefined;
      const mode = ctx?.bus.get("session.mode") as string | undefined;
      logger.promptSubmitted({ source, text: prompt, model, mode });
      awaitingResponse = true;

      return { exitCode: 0 };
    },

    async PreToolUse(req) {
      if (!logger) return { exitCode: 0 };

      const tool = req.tool ?? "unknown";
      lastToolName = tool;

      // Parse input from the hook request
      let input: Record<string, unknown> = {};
      if (req.input) {
        try {
          input = typeof req.input === "string" ? JSON.parse(req.input) : req.input as Record<string, unknown>;
        } catch {
          input = { raw: String(req.input).slice(0, 1000) };
        }
      }

      logger.toolCalled(tool, input);
      return { exitCode: 0 };
    },

    async PostToolUse(req) {
      if (!logger) return { exitCode: 0 };

      const tool = req.tool ?? lastToolName ?? "unknown";

      // PostToolUse may have output in the request
      let output: string | undefined;
      if (req.input) {
        try {
          const parsed = typeof req.input === "string" ? JSON.parse(req.input) : req.input as Record<string, unknown>;
          output = parsed.output ? String(parsed.output) : undefined;
        } catch {
          // No output to capture
        }
      }

      logger.toolCompleted(tool, output);
      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (!pluginCtx.flags["--audit"]) return;

    ctx = pluginCtx;
    const dir = pluginCtx.flags["--audit-dir"] as string | undefined;
    logger = new AuditLogger(dir || undefined);

    // Expose logger on bus for web API access and cross-plugin use
    ctx.bus.set("audit.logger", logger);

    // ── Source attribution — set pendingSource before UserPromptSubmit fires ──

    // Ralph prompt submissions
    ctx.bus.on("ralph.prompt", () => {
      if (logger) logger.pendingSource = "ralph";
    });

    // Clio step events
    ctx.bus.on("clio.step", () => {
      if (logger) logger.pendingSource = "clio";
    });

    // Recipe prompt submissions
    ctx.bus.on("recipe.started", (data: unknown) => {
      const recipe = data as { name?: string } | undefined;
      if (!recipe?.name?.toLowerCase().includes("submit") || !logger) return;
      logger.pendingSource = "recipe";
    });

    // API prompts (web UI chat)
    ctx.bus.on("api.prompt", () => {
      if (logger) logger.pendingSource = "api";
    });

    // ── Capture Claude's text messages (all sessions) ──

    // Active session messages
    ctx.bus.on("session.message", (data: unknown) => {
      if (!logger) return;
      const message = data as string | undefined;
      if (message) logger.messageReceived(message);
    });

    // Per-session messages (for backgrounded sessions)
    // Wire when SessionManager becomes available
    const wireSessionMessages = () => {
      const manager = ctx?.bus.get("sessions.manager") as import("../session.js").SessionManager | undefined;
      if (!manager) return false;
      manager.on("session-created", (session: import("../session.js").Session) => {
        ctx?.bus.on(`sessions.${session.id}.message`, (data: unknown) => {
          if (!logger) return;
          const message = data as string | undefined;
          if (!message) return;
          // Only log if this isn't the active session (active is already covered above)
          if (manager.activeId !== session.id) {
            const prevSession = logger.session;
            logger.session = session.id;
            logger.messageReceived(message);
            logger.session = prevSession;
          }
        });
      });
      return true;
    };
    if (!wireSessionMessages()) {
      // Manager not ready yet — retry shortly
      setTimeout(wireSessionMessages, 200);
    }

    // ── Detect turn completion ──
    // When session goes idle (no activity, not blocking), the turn is done

    let wasActive = false;
    ctx.bus.on("session", () => {
      if (!logger || !awaitingResponse) return;
      const activity = ctx?.bus.get("session.activity");
      const blocking = ctx?.bus.get("session.blocking") as boolean | undefined;

      // Track activity transitions
      if (activity !== null) {
        wasActive = true;
        return;
      }

      // Went from active to idle (and not blocking) → turn complete
      if (wasActive && !blocking) {
        const tokens = ctx?.bus.get("session.tokens") as number | undefined;
        logger.completeTurn(tokens);
        awaitingResponse = false;
        wasActive = false;
      }
    });
  },

  // onStdin removed — UserPromptSubmit bridge handler captures prompts with actual text

  async destroy() {
    if (logger) {
      logger.flush();
      logger = null;
    }
    ctx = null;
    awaitingResponse = false;
  },
};

export default plugin;
