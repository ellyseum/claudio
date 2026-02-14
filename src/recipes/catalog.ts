/**
 * Core recipe catalog — state-aware PTY scripts for Claude Code TUI interactions.
 *
 * Each recipe checks bus state before executing and verifies after.
 * TUI sequences from tui-sequences.ts drive the actual key presses.
 *
 * These recipes are the building blocks for .clio scripts and the recipe REST API.
 */

import { TUI } from "../tui-sequences.js";
import type { EventBus } from "../event-bus.js";
import type { Recipe } from "./types.js";
import type { SessionState } from "../builtin/session-parser.js";

// ── Helpers ──────────────────────────────────────────────────────────

function getSessionState(bus: EventBus): SessionState | null {
  return (bus.get("session.state") as SessionState) ?? null;
}

function isIdle(bus: EventBus): boolean {
  const state = getSessionState(bus);
  if (!state) return false;
  return state.activity === null && !state.blocking;
}

function getCurrentMode(bus: EventBus): string {
  return (bus.get("session.mode") as string) ?? "default";
}

// ── switchModel ─────────────────────────────────────────────────────

/**
 * Switch Claude's model via the model picker.
 *
 * Opens the model picker with Escape (dismiss any current state) then
 * /model command, navigates to the target, and confirms.
 */
export function switchModel(target: string, thinking?: number): Recipe {
  const normalizedTarget = target.toLowerCase().replace(/^claude[-\s]?/, "");

  return {
    name: `switchModel(${target}${thinking !== undefined ? `, thinking=${thinking}` : ""})`,

    check(bus) {
      const model = (bus.get("session.model") as string)?.toLowerCase() ?? "";
      if (!model) return true; // No model info yet, try the switch
      const match = TUI.modelAliases.get(normalizedTarget);
      if (match) return !match.some((a) => model.includes(a));
      return !model.includes(normalizedTarget);
    },

    steps: [
      // Dismiss any popup / clear input
      {
        send: [TUI.keys.escape, TUI.keys.ctrlU],
        delay: 200,
        label: "Clear state",
      },
      // Open model picker via /model command
      {
        send: ["/model", TUI.keys.enter],
        expect: /model|select|opus|sonnet|haiku/i,
        timeout: 3000,
        label: "Open model picker",
      },
      // Type target model name to filter
      {
        send: normalizedTarget,
        delay: 300,
        label: "Filter model",
      },
      // Select the filtered result
      {
        send: TUI.keys.enter,
        expect: /\u23F5|model|selected/i,
        timeout: 3000,
        delay: 300,
        label: "Confirm selection",
      },
      // Handle thinking level if specified
      ...(thinking !== undefined
        ? [
            {
              send: [`/thinking ${thinking}`, TUI.keys.enter],
              delay: 500,
              label: `Set thinking to ${thinking}`,
            },
          ]
        : []),
    ],

    verify(bus) {
      // Model switching may not immediately reflect in bus state.
      // Soft verify — don't fail if we can't confirm yet.
      const model = (bus.get("session.model") as string)?.toLowerCase() ?? "";
      if (!model) return true; // Bus doesn't have model yet, trust the TUI
      const match = TUI.modelAliases.get(normalizedTarget);
      if (match) return match.some((a) => model.includes(a));
      return model.includes(normalizedTarget);
    },
  };
}

// ── switchPermissionMode ────────────────────────────────────────────

/**
 * Cycle through permission modes using Shift+Tab until target is reached.
 *
 * Mode cycle: default → accept-edits → bypass → plan → default → ...
 * Max 4 presses (full cycle).
 */
export function switchPermissionMode(
  target: "default" | "accept-edits" | "bypass" | "plan",
): Recipe {
  return {
    name: `switchPermissionMode(${target})`,

    check(bus) {
      return getCurrentMode(bus) !== target;
    },

    steps: Array.from({ length: 4 }, (_, i) => ({
      send: TUI.keys.shiftTab,
      expect: /\u23F5|\u23F8/,
      timeout: 2000,
      delay: 200,
      label: `Shift+Tab ${i + 1}/4`,
      precondition: (bus: EventBus) => getCurrentMode(bus) !== target,
    })),

    verify(bus) {
      return getCurrentMode(bus) === target;
    },
  };
}

// ── submitPrompt ────────────────────────────────────────────────────

/**
 * Submit a prompt to Claude.
 *
 * Waits for idle state, clears input, types the prompt, and sends Enter.
 */
export function submitPrompt(text: string): Recipe {
  return {
    name: "submitPrompt",

    steps: [
      {
        send: TUI.keys.ctrlU,
        delay: 100,
        label: "Clear input line",
        precondition: (bus) => isIdle(bus),
      },
      {
        send: text,
        delay: 200,
        label: "Type prompt",
      },
      {
        send: TUI.keys.enter,
        expect: TUI.patterns.spinnerActive,
        timeout: 10000,
        delay: 0,
        label: "Submit",
      },
    ],
  };
}

// ── waitForIdle ─────────────────────────────────────────────────────

/**
 * Wait until Claude finishes its current operation (no spinner, no blocking).
 *
 * Polls bus state. Timeout default: 120s.
 */
export function waitForIdle(timeout = 120000): Recipe {
  return {
    name: "waitForIdle",

    check(bus) {
      return !isIdle(bus);
    },

    steps: [
      {
        send: "", // No-op send
        expect: /\u23BF\s+Done|done|completed/i,
        timeout,
        delay: 0,
        label: `Wait for idle (max ${Math.round(timeout / 1000)}s)`,
      },
    ],

    verify: isIdle,
  };
}

// ── interruptResponse ───────────────────────────────────────────────

/**
 * Send Escape to interrupt Claude's current response.
 */
export function interruptResponse(): Recipe {
  return {
    name: "interruptResponse",

    check(bus) {
      const state = getSessionState(bus);
      return state?.activity !== null;
    },

    steps: [
      {
        send: TUI.keys.escape,
        delay: 500,
        label: "Interrupt",
      },
    ],
  };
}

// ── approvePlan / rejectPlan ────────────────────────────────────────

export function approvePlan(): Recipe {
  return {
    name: "approvePlan",

    check(bus) {
      const state = getSessionState(bus);
      return state?.blocking === true && state.blockingType === "plan-approval";
    },

    steps: [
      {
        send: "y",
        delay: 300,
        label: "Approve plan",
        precondition: (bus) => {
          const state = getSessionState(bus);
          return state?.blockingType === "plan-approval";
        },
      },
    ],
  };
}

export function rejectPlan(): Recipe {
  return {
    name: "rejectPlan",

    check(bus) {
      const state = getSessionState(bus);
      return state?.blocking === true && state.blockingType === "plan-approval";
    },

    steps: [
      {
        send: "n",
        delay: 300,
        label: "Reject plan",
        precondition: (bus) => {
          const state = getSessionState(bus);
          return state?.blockingType === "plan-approval";
        },
      },
    ],
  };
}

// ── approveToolUse / rejectToolUse ──────────────────────────────────

export function approveToolUse(): Recipe {
  return {
    name: "approveToolUse",

    check(bus) {
      const state = getSessionState(bus);
      return state?.blocking === true && state.blockingType === "tool-approval";
    },

    steps: [
      {
        send: "y",
        delay: 300,
        label: "Approve tool use",
        precondition: (bus) => {
          const state = getSessionState(bus);
          return state?.blockingType === "tool-approval";
        },
      },
    ],
  };
}

export function rejectToolUse(): Recipe {
  return {
    name: "rejectToolUse",

    check(bus) {
      const state = getSessionState(bus);
      return state?.blocking === true && state.blockingType === "tool-approval";
    },

    steps: [
      {
        send: "n",
        delay: 300,
        label: "Reject tool use",
        precondition: (bus) => {
          const state = getSessionState(bus);
          return state?.blockingType === "tool-approval";
        },
      },
    ],
  };
}
