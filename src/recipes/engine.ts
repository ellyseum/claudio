/**
 * RecipeExecutor — runs Recipe sequences against Claude Code's PTY.
 *
 * Maintains a rolling output buffer (8KB) for pattern matching.
 * The recipe-runner plugin feeds PTY output via feedOutput().
 * Bus state is used for preconditions and verification.
 */

import type { EventBus } from "../event-bus.js";
import type { Recipe, RecipeStep, RecipeResult } from "./types.js";
import { stripAnsi } from "../ansi.js";

const MAX_BUFFER = 8192;
const DEFAULT_TIMEOUT = 5000;
const DEFAULT_DELAY = 150;
const INTER_SEND_DELAY = 50;

export class RecipeExecutor {
  private buffer = "";
  private waitResolve: ((matched: RegExpMatchArray) => void) | null = null;
  private waitPattern: RegExp | null = null;
  private running = false;

  constructor(
    private write: (data: string) => void,
    private bus: EventBus,
  ) {}

  /** Feed PTY output for pattern matching. Called by recipe-runner plugin. */
  feedOutput(data: string): void {
    // Strip ANSI escape codes so patterns (e.g. spinner glyphs) can match
    const clean = stripAnsi(data);
    this.buffer += clean;
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer = this.buffer.slice(-MAX_BUFFER);
    }

    // Check if anyone is waiting for a pattern
    if (this.waitPattern && this.waitResolve) {
      const match = this.buffer.match(this.waitPattern);
      if (match) {
        const resolve = this.waitResolve;
        this.waitPattern = null;
        this.waitResolve = null;
        this.buffer = "";
        resolve(match);
      }
    }
  }

  /** Whether a recipe is currently executing */
  get isRunning(): boolean {
    return this.running;
  }

  /** Get current output buffer (for recipes that need to inspect raw output) */
  getBuffer(): string {
    return this.buffer;
  }

  /** Execute a recipe. Returns result with ok/error. */
  async run(recipe: Recipe): Promise<RecipeResult> {
    if (this.running) {
      return { ok: false, error: "Another recipe is already running" };
    }

    this.running = true;
    this.buffer = "";
    this.bus.emit("recipe.started", { name: recipe.name });

    try {
      // Check if recipe is needed
      if (recipe.check && !recipe.check(this.bus)) {
        this.bus.emit("recipe.completed", { name: recipe.name, skipped: true });
        return { ok: true, skipped: true };
      }

      // Execute steps
      for (let i = 0; i < recipe.steps.length; i++) {
        const step = recipe.steps[i];
        this.bus.emit("recipe.step", { name: recipe.name, step: i, label: step.label });

        const result = await this.executeStep(step);
        if (!result.ok) {
          this.bus.emit("recipe.failed", { name: recipe.name, step: i, error: result.error });
          return { ok: false, failedStep: i, error: result.error };
        }
      }

      // Verify final state
      if (recipe.verify && !recipe.verify(this.bus)) {
        // One retry — wait a beat and check again
        await this.delay(500);
        if (!recipe.verify(this.bus)) {
          const error = "Post-verification failed";
          this.bus.emit("recipe.failed", { name: recipe.name, error });
          return { ok: false, error };
        }
      }

      this.bus.emit("recipe.completed", { name: recipe.name });
      return { ok: true };
    } finally {
      this.running = false;
      this.waitPattern = null;
      this.waitResolve = null;
    }
  }

  private async executeStep(step: RecipeStep): Promise<RecipeResult> {
    // Check precondition
    if (step.precondition && !step.precondition(this.bus)) {
      return { ok: true, skipped: true };
    }

    // Send data
    const sends = Array.isArray(step.send) ? step.send : [step.send];
    for (let i = 0; i < sends.length; i++) {
      this.write(sends[i]);
      if (i < sends.length - 1) {
        await this.delay(INTER_SEND_DELAY);
      }
    }

    // Wait for expected pattern
    if (step.expect) {
      const timeout = step.timeout ?? DEFAULT_TIMEOUT;
      const matched = await this.waitFor(step.expect, timeout);
      if (!matched) {
        return {
          ok: false,
          error: `Timeout (${timeout}ms) waiting for pattern: ${step.expect.source}${step.label ? ` [${step.label}]` : ""}`,
        };
      }
    }

    // Post-step delay
    const delayMs = step.delay ?? DEFAULT_DELAY;
    if (delayMs > 0) {
      await this.delay(delayMs);
    }

    return { ok: true };
  }

  /** Wait for a pattern to appear in the output buffer */
  private waitFor(pattern: RegExp, timeout: number): Promise<RegExpMatchArray | null> {
    // Check buffer immediately
    const immediate = this.buffer.match(pattern);
    if (immediate) {
      this.buffer = "";
      return Promise.resolve(immediate);
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waitPattern = null;
        this.waitResolve = null;
        resolve(null);
      }, timeout);

      this.waitPattern = pattern;
      this.waitResolve = (match) => {
        clearTimeout(timer);
        resolve(match);
      };
    });
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
