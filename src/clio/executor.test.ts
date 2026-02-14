/**
 * ClioExecutor unit tests.
 *
 * Tests the .clio script runner: step dispatch, recipe mapping, bus events.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ClioExecutor } from "./executor.js";
import { createEventBus } from "../event-bus.js";
import type { RecipeExecutor } from "../recipes/engine.js";
import type { ClioScript } from "./parser.js";

let bus: ReturnType<typeof createEventBus>;
let mockRecipes: RecipeExecutor;
let executor: ClioExecutor;

beforeEach(() => {
  bus = createEventBus();
  mockRecipes = {
    run: vi.fn().mockResolvedValue({ ok: true }),
    feedOutput: vi.fn(),
    isRunning: false,
    getBuffer: () => "",
  } as unknown as RecipeExecutor;
  executor = new ClioExecutor(mockRecipes, bus);
});

describe("ClioExecutor", () => {
  it("runs empty script successfully", async () => {
    const script: ClioScript = { name: "empty", steps: [] };
    const result = await executor.run(script);
    expect(result.ok).toBe(true);
  });

  it("dispatches model step to switchModel recipe", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ model: "opus", thinking: 3 }],
    };

    await executor.run(script);
    expect(mockRecipes.run).toHaveBeenCalledTimes(1);
    const recipe = (mockRecipes.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(recipe.name).toContain("switchModel");
  });

  it("dispatches mode step to switchPermissionMode recipe", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ mode: "bypass" }],
    };

    await executor.run(script);
    const recipe = (mockRecipes.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(recipe.name).toContain("switchPermissionMode");
  });

  it("dispatches prompt step to submitPrompt recipe", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ prompt: "Fix the bug" }],
    };

    await executor.run(script);
    expect(mockRecipes.run).toHaveBeenCalledTimes(1);
  });

  it("dispatches wait step to waitForIdle recipe", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ wait: "idle", timeout: 60 }],
    };

    await executor.run(script);
    const recipe = (mockRecipes.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(recipe.name).toContain("waitForIdle");
  });

  it("dispatches interrupt step", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ interrupt: true }],
    };

    await executor.run(script);
    const recipe = (mockRecipes.run as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(recipe.name).toContain("interruptResponse");
  });

  it("dispatches approve/reject steps", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{ approve: "plan" }, { reject: "tool" }],
    };

    await executor.run(script);
    expect(mockRecipes.run).toHaveBeenCalledTimes(2);
  });

  it("handles ralph control via bus events", async () => {
    const events: unknown[] = [];
    bus.on("ralph.command", (data) => events.push(data));

    const script: ClioScript = {
      name: "test",
      steps: [{ ralph: true }, { ralph: false }],
    };

    await executor.run(script);
    expect(events).toEqual(["on", "off"]);
    // Ralph steps don't call recipes
    expect(mockRecipes.run).not.toHaveBeenCalled();
  });

  it("handles delay steps", async () => {
    const start = Date.now();
    const script: ClioScript = {
      name: "test",
      steps: [{ delay: 0.05 }], // 50ms
    };

    await executor.run(script);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(40);
  });

  it("stops on first failure", async () => {
    (mockRecipes.run as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: "step failed" });

    const script: ClioScript = {
      name: "test",
      steps: [{ mode: "bypass" }, { model: "opus" }, { prompt: "hi" }],
    };

    const result = await executor.run(script);
    expect(result.ok).toBe(false);
    expect(result.failedStepIndex).toBe(1);
    expect(result.error).toContain("step failed");
    // Third step should not execute
    expect(mockRecipes.run).toHaveBeenCalledTimes(2);
  });

  it("emits clio events", async () => {
    const events: string[] = [];
    bus.on("clio.step", () => events.push("step"));
    bus.on("clio.completed", () => events.push("completed"));

    const script: ClioScript = {
      name: "test",
      steps: [{ delay: 0.01 }],
    };

    await executor.run(script);
    expect(events).toEqual(["step", "completed"]);
  });

  it("skips unknown step types gracefully", async () => {
    const script: ClioScript = {
      name: "test",
      steps: [{} as any],
    };

    const result = await executor.run(script);
    expect(result.ok).toBe(true);
  });
});
