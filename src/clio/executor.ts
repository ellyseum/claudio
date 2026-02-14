/**
 * ClioExecutor — runs .clio recipe playlists sequentially.
 *
 * Maps each ClioStep to a recipe from the catalog and executes via RecipeExecutor.
 * Simple linear execution — no conditionals, no loops, no scheduling.
 * Complex orchestration belongs in the incubator.
 */

import type { EventBus } from "../event-bus.js";
import type { RecipeExecutor } from "../recipes/engine.js";
import type { RecipeResult } from "../recipes/types.js";
import type { ClioScript, ClioStep } from "./parser.js";
import {
  switchModel,
  switchPermissionMode,
  submitPrompt,
  waitForIdle,
  interruptResponse,
  approvePlan,
  rejectPlan,
  approveToolUse,
  rejectToolUse,
} from "../recipes/catalog.js";

export interface ClioResult {
  ok: boolean;
  error?: string;
  failedStepIndex?: number;
  failedStep?: ClioStep;
}

export class ClioExecutor {
  constructor(
    private recipes: RecipeExecutor,
    private bus: EventBus,
  ) {}

  async run(script: ClioScript): Promise<ClioResult> {
    for (let i = 0; i < script.steps.length; i++) {
      const step = script.steps[i];
      this.bus.emit("clio.step", { index: i, step });

      const result = await this.executeStep(step);
      if (!result.ok) {
        return {
          ok: false,
          error: result.error ?? `Step ${i} failed`,
          failedStepIndex: i,
          failedStep: step,
        };
      }
    }

    this.bus.emit("clio.completed", { name: script.name });
    return { ok: true };
  }

  private async executeStep(step: ClioStep): Promise<RecipeResult> {
    // Model switch
    if (step.model) {
      return this.recipes.run(switchModel(step.model, step.thinking));
    }

    // Permission mode
    if (step.mode) {
      const target = step.mode as "default" | "accept-edits" | "bypass" | "plan";
      return this.recipes.run(switchPermissionMode(target));
    }

    // Submit prompt
    if (step.prompt) {
      return this.recipes.run(submitPrompt(step.prompt));
    }

    // Wait for idle
    if (step.wait === "idle") {
      const timeout = step.timeout ? step.timeout * 1000 : 120000;
      return this.recipes.run(waitForIdle(timeout));
    }

    // Interrupt
    if (step.interrupt) {
      return this.recipes.run(interruptResponse());
    }

    // Approve
    if (step.approve === "plan") return this.recipes.run(approvePlan());
    if (step.approve === "tool") return this.recipes.run(approveToolUse());

    // Reject
    if (step.reject === "plan") return this.recipes.run(rejectPlan());
    if (step.reject === "tool") return this.recipes.run(rejectToolUse());

    // Ralph control
    if (step.ralph !== undefined) {
      if (step.ralph) {
        this.bus.emit("ralph.command", "on");
      } else {
        this.bus.emit("ralph.command", "off");
      }
      return { ok: true };
    }

    // Delay
    if (step.delay) {
      await new Promise((resolve) => setTimeout(resolve, step.delay! * 1000));
      return { ok: true };
    }

    return { ok: true }; // Unknown step type — skip
  }
}
