/**
 * Context Awareness plugin — monitors Claude's context window and warns
 * via PreToolUse injection when context is running low.
 *
 * Reads `session.contextRemaining` from the bus (published by session-parser)
 * and injects warnings with a simple state machine:
 *
 *   contextLeft = 0 (healthy)  → no output
 *   contextLeft appears (0→N%) → [!!WARNING!! ctx-left: N%]  (first breach)
 *   contextLeft changes (N→M%) → [ctx-left: M%]              (subsequent changes)
 *   contextLeft unchanged       → no output                   (silence)
 *
 * State is per-session so multiple sessions get independent tracking.
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

// ── Per-session tracking ─────────────────────────────────────────────

interface SessionContextState {
  /** Current context % remaining (0 = not detected / healthy) */
  contextLeft: number;
  /** Previous context % remaining */
  lastContextLeft: number;
  /** True when first breach detected, false after warning shown */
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

  // After session-parser (-50) so contextRemaining is already published
  order: { priority: -15, after: ["session-parser"] },

  flags: [
    { name: "--no-context-warnings", type: "boolean", description: "Disable context window warnings", default: false },
  ],

  bridgeHandlers: {
    async PreToolUse() {
      if (!enabled || !ctx) {
        return { exitCode: 0 };
      }

      const sessionId = (ctx.bus.get("sessions.manager") as { activeId: string } | undefined)?.activeId || "main";
      const state = getSessionState(sessionId);

      // Read context remaining from bus
      const perSession = ctx.bus.get(`sessions.${sessionId}.state`) as { contextRemaining: number | null } | undefined;
      const contextRemaining = perSession?.contextRemaining ?? (ctx.bus.get("session.contextRemaining") as number | null);

      // Update state
      state.lastContextLeft = state.contextLeft;
      state.contextLeft = contextRemaining ?? 0;

      // Publish to bus for other consumers
      ctx.bus.set("context.left", state.contextLeft);
      ctx.bus.set(`sessions.${sessionId}.contextLeft`, state.contextLeft);

      // First breach: was 0 (healthy), now has a value
      if (state.lastContextLeft === 0 && state.contextLeft > 0) {
        state.warningPending = true;
      }

      // Only show when value exists and changed
      if (state.contextLeft === 0 || state.lastContextLeft === state.contextLeft) {
        return { exitCode: 0 };
      }

      // Build the message
      const prefix = state.warningPending ? "!!WARNING!! " : "";
      state.warningPending = false;

      // Emit level change event
      ctx.bus.emit("context.level", {
        sessionId,
        contextLeft: state.contextLeft,
        firstBreach: prefix.length > 0,
      });

      return {
        exitCode: 0,
        output: `[${prefix}ctx-left: ${state.contextLeft}%]`,
      };
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.flags["--no-context-warnings"]) return;

    ctx = pluginCtx;
    enabled = true;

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
