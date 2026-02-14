/**
 * Recipe types — state-aware PTY scripting primitives.
 *
 * A Recipe is a named sequence of steps that interact with Claude Code's TUI.
 * Each step sends input and optionally waits for expected output patterns.
 * Recipes check bus state before executing and verify state after.
 */

import type { EventBus } from "../event-bus.js";

/** What to send + what to expect in response */
export interface RecipeStep {
  /** What to send to PTY. Array items are sent sequentially with delay between. */
  send: string | string[];
  /** Wait for this pattern in output before proceeding */
  expect?: RegExp;
  /** Max ms to wait for expect pattern (default: 5000) */
  timeout?: number;
  /** Delay ms after match before next step (default: 150) */
  delay?: number;
  /** Skip this step if precondition returns false */
  precondition?: (bus: EventBus) => boolean;
  /** Human-readable label for logging/debugging */
  label?: string;
}

/** A named, state-aware sequence of PTY interactions */
export interface Recipe {
  /** Recipe name for logging */
  name: string;
  /** If returns false, skip entirely (already in target state) */
  check?: (bus: EventBus) => boolean;
  /** Ordered steps to execute */
  steps: RecipeStep[];
  /** Post-execution verification — returns true if state is correct */
  verify?: (bus: EventBus) => boolean;
}

/** Result of executing a recipe */
export interface RecipeResult {
  ok: boolean;
  /** Which step failed (0-indexed), undefined if check/verify failed */
  failedStep?: number;
  /** Error description */
  error?: string;
  /** True if recipe was skipped (check returned false) */
  skipped?: boolean;
}
