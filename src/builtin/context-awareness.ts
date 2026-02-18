/**
 * Context Awareness plugin — monitors Claude's context window and warns
 * via PreToolUse injection when context is running low.
 *
 * Reads `session.contextRemaining` from the bus (published by session-parser)
 * and injects graduated warnings:
 *   > 25%  — healthy, no output
 *   15-25% — low: inject once on crossing + every 10th tool call
 *   < 15%  — critical: inject every tool call
 *
 * Also publishes `context.level` to the bus for ralph/web-ui consumption.
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

// ── Per-session tracking ─────────────────────────────────────────────

interface SessionContextState {
  lastLevel: "healthy" | "low" | "critical";
  lastWarnedPct: number | null;
  toolCallCount: number;
}

const sessionStates = new Map<string, SessionContextState>();

function getSessionState(sessionId: string): SessionContextState {
  let state = sessionStates.get(sessionId);
  if (!state) {
    state = { lastLevel: "healthy", lastWarnedPct: null, toolCallCount: 0 };
    sessionStates.set(sessionId, state);
  }
  return state;
}

// ── Plugin state ─────────────────────────────────────────────────────

let ctx: PluginContext | null = null;
let enabled = false;
let warnPct = 25;
let criticalPct = 15;

// ── Plugin ───────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "context-awareness",
  description: "Context window monitoring",

  // After session-parser (-50) so contextRemaining is already published
  order: { priority: -15, after: ["session-parser"] },

  flags: [
    { name: "--no-context-warnings", type: "boolean", description: "Disable context window warnings", default: false },
    { name: "--context-warn-pct", type: "number", description: "Low context threshold % (default: 25)", default: 25 },
    { name: "--context-critical-pct", type: "number", description: "Critical context threshold % (default: 15)", default: 15 },
  ],

  bridgeHandlers: {
    async PreToolUse(req) {
      if (!enabled || !ctx) {
        return { exitCode: 0 };
      }

      // Determine which session triggered this hook (use active session from bus)
      const sessionId = (ctx.bus.get("sessions.manager") as { activeId: string } | undefined)?.activeId || "main";
      const state = getSessionState(sessionId);
      state.toolCallCount++;

      // Read context remaining from bus (per-session or active session)
      let pct = ctx.bus.get(`sessions.${sessionId}.state`) as { contextRemaining: number | null } | undefined;
      const contextRemaining = pct?.contextRemaining ?? (ctx.bus.get("session.contextRemaining") as number | null);

      if (contextRemaining === null || contextRemaining === undefined) {
        return { exitCode: 0 };
      }

      // Determine level
      let level: "healthy" | "low" | "critical";
      if (contextRemaining < criticalPct) {
        level = "critical";
      } else if (contextRemaining <= warnPct) {
        level = "low";
      } else {
        level = "healthy";
      }

      // Publish level to bus
      ctx.bus.set("context.level", level);
      ctx.bus.set(`sessions.${sessionId}.contextLevel`, level);

      // Emit on level change
      if (level !== state.lastLevel) {
        ctx.bus.emit("context.level", { sessionId, level, pct: contextRemaining });
      }

      const previousLevel = state.lastLevel;
      state.lastLevel = level;

      // Decide whether to inject a warning
      let shouldWarn = false;

      if (level === "healthy") {
        // No warning needed
        return { exitCode: 0 };
      }

      if (level === "critical") {
        // Always warn on critical
        shouldWarn = true;
      } else if (level === "low") {
        // Warn once on crossing into low, then every 10th tool call
        if (previousLevel === "healthy") {
          shouldWarn = true;
        } else if (state.toolCallCount % 10 === 0) {
          shouldWarn = true;
        }
      }

      if (!shouldWarn) {
        return { exitCode: 0 };
      }

      state.lastWarnedPct = contextRemaining;

      if (level === "critical") {
        return {
          exitCode: 0,
          output: `[CTX ${contextRemaining}%!] CRITICAL — checkpoint NOW or context will compact. \`mcp__claudio__checkpoint\` then \`/clear\`.`,
        };
      }

      return {
        exitCode: 0,
        output: `[CTX ${contextRemaining}%] Context running low. Run \`mcp__claudio__checkpoint\` then \`/clear\` when ready.`,
      };
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.flags["--no-context-warnings"]) return;

    ctx = pluginCtx;
    enabled = true;
    warnPct = (pluginCtx.flags["--context-warn-pct"] as number) ?? 25;
    criticalPct = (pluginCtx.flags["--context-critical-pct"] as number) ?? 15;

    // Clean up session states when sessions exit
    const manager = pluginCtx.bus.get("sessions.manager") as { on(event: string, cb: (data: { id: string }) => void): void } | undefined;
    if (manager) {
      manager.on("session-exit", ({ id }) => {
        sessionStates.delete(id);
      });
    }
  },

  async destroy() {
    enabled = false;
    ctx = null;
    sessionStates.clear();
  },
};

export default plugin;
