/**
 * Context Awareness plugin — monitors Claude's context window and warns
 * via PreToolUse injection when context is running low.
 *
 * Reads `session.contextRemaining` from the bus (published by session-parser):
 *   contextLeft = 0 (healthy)  → no output
 *   contextLeft appears (0→N%) → [!!WARNING!! ctx-left: N%]  (first breach)
 *   contextLeft changes (N→M%) → [ctx-left: M%]              (subsequent changes)
 *   contextLeft unchanged       → no output                   (silence)
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

// ── Per-session tracking ─────────────────────────────────────────────

interface SessionContextState {
  contextLeft: number;
  lastContextLeft: number;
  warningPending: boolean;
}

const sessionStates = new Map<string, SessionContextState>();

function getSessionState(sessionId: string): SessionContextState {
  let state = sessionStates.get(sessionId);
  if (!state) {
    state = { contextLeft: 0, lastContextLeft: 0, warningPending: false };
    sessionStates.set(sessionId, state);
  }
  return state;
}

// ── Plugin state ─────────────────────────────────────────────────────

let ctx: PluginContext | null = null;
let enabled = false;

// ── Plugin ───────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "context-awareness",
  description: "Context window monitoring",

  order: { priority: -15, after: ["session-parser"] },

  flags: [
    { name: "--no-context-warnings", type: "boolean", description: "Disable context window warnings", default: false },
  ],

  bridgeHandlers: {
    async PreToolUse() {
      if (!enabled || !ctx) return { exitCode: 0 };

      const sessionId = (ctx.bus.get("sessions.manager") as { activeId: string } | undefined)?.activeId || "main";
      const state = getSessionState(sessionId);

      const perSession = ctx.bus.get(`sessions.${sessionId}.state`) as { contextRemaining: number | null } | undefined;
      const contextRemaining = perSession?.contextRemaining ?? (ctx.bus.get("session.contextRemaining") as number | null);

      state.lastContextLeft = state.contextLeft;
      state.contextLeft = contextRemaining ?? 0;

      ctx.bus.set("context.left", state.contextLeft);

      if (state.lastContextLeft === 0 && state.contextLeft > 0) {
        state.warningPending = true;
      }

      if (state.contextLeft === 0 || state.lastContextLeft === state.contextLeft) {
        return { exitCode: 0 };
      }

      const prefix = state.warningPending ? "!!WARNING!! " : "";
      state.warningPending = false;

      ctx.bus.emit("context.level", { sessionId, contextLeft: state.contextLeft, firstBreach: prefix.length > 0 });

      return { exitCode: 0, output: `[${prefix}ctx-left: ${state.contextLeft}%]` };
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.flags["--no-context-warnings"]) return;
    ctx = pluginCtx;
    enabled = true;
  },

  async destroy() {
    enabled = false;
    ctx = null;
    sessionStates.clear();
  },
};

export default plugin;
