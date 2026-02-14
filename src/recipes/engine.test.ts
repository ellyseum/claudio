/**
 * RecipeExecutor unit tests.
 *
 * Tests the recipe execution engine: step execution, pattern matching,
 * timeout handling, preconditions, and verification.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { RecipeExecutor } from "./engine.js";
import { createEventBus } from "../event-bus.js";
import type { Recipe, RecipeStep } from "./types.js";

let write: ReturnType<typeof vi.fn>;
let bus: ReturnType<typeof createEventBus>;
let executor: RecipeExecutor;

beforeEach(() => {
  write = vi.fn();
  bus = createEventBus();
  executor = new RecipeExecutor(write, bus);
});

describe("RecipeExecutor", () => {
  describe("feedOutput", () => {
    it("feeds output to the buffer", () => {
      executor.feedOutput("hello");
      expect(executor.getBuffer()).toBe("hello");
    });

    it("strips ANSI codes from output", () => {
      executor.feedOutput("\x1b[31mred\x1b[0m");
      expect(executor.getBuffer()).toBe("red");
    });

    it("caps buffer at 8KB", () => {
      const big = "x".repeat(10000);
      executor.feedOutput(big);
      expect(executor.getBuffer().length).toBeLessThanOrEqual(8192);
    });

    it("resolves waitFor when pattern matches", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [
          { send: "go", expect: /done/, timeout: 1000 },
        ],
      };

      const runPromise = executor.run(recipe);

      // Simulate output arriving after send
      setTimeout(() => executor.feedOutput("processing... done!"), 50);

      const result = await runPromise;
      expect(result.ok).toBe(true);
    });
  });

  describe("isRunning", () => {
    it("returns false initially", () => {
      expect(executor.isRunning).toBe(false);
    });

    it("returns true during execution", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", delay: 100 }],
      };

      const promise = executor.run(recipe);
      // isRunning should be true during execution
      expect(executor.isRunning).toBe(true);
      await promise;
      expect(executor.isRunning).toBe(false);
    });
  });

  describe("run", () => {
    it("rejects concurrent execution", async () => {
      const slow: Recipe = {
        name: "slow",
        steps: [{ send: "go", expect: /done/, timeout: 500 }],
      };

      const first = executor.run(slow);
      const second = await executor.run(slow);

      expect(second.ok).toBe(false);
      expect(second.error).toContain("already running");

      // Feed output to resolve first recipe
      executor.feedOutput("done");
      await first;
    });

    it("skips recipe when check returns false", async () => {
      const recipe: Recipe = {
        name: "test",
        check: () => false,
        steps: [{ send: "should not run" }],
      };

      const result = await recipe.check!(bus) ? await executor.run(recipe) : { ok: true, skipped: true };
      // When check returns false, recipe should be skipped
      const actual = await executor.run(recipe);
      expect(actual.ok).toBe(true);
      expect(actual.skipped).toBe(true);
      expect(write).not.toHaveBeenCalled();
    });

    it("executes steps in order", async () => {
      const calls: string[] = [];
      write.mockImplementation((data: string) => calls.push(data));

      const recipe: Recipe = {
        name: "test",
        steps: [
          { send: "step1", delay: 10 },
          { send: "step2", delay: 10 },
          { send: "step3", delay: 10 },
        ],
      };

      await executor.run(recipe);
      expect(calls).toEqual(["step1", "step2", "step3"]);
    });

    it("sends multiple items per step with inter-send delay", async () => {
      const calls: string[] = [];
      write.mockImplementation((data: string) => calls.push(data));

      const recipe: Recipe = {
        name: "test",
        steps: [{ send: ["a", "b", "c"], delay: 10 }],
      };

      await executor.run(recipe);
      expect(calls).toEqual(["a", "b", "c"]);
    });

    it("times out when pattern is not matched", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", expect: /never_matches/, timeout: 100 }],
      };

      const result = await executor.run(recipe);
      expect(result.ok).toBe(false);
      expect(result.failedStep).toBe(0);
      expect(result.error).toContain("Timeout");
    });

    it("skips step when precondition returns false", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [
          { send: "should skip", precondition: () => false, delay: 10 },
          { send: "should run", delay: 10 },
        ],
      };

      await executor.run(recipe);
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith("should run");
    });

    it("runs verification after steps", async () => {
      let verified = false;
      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", delay: 10 }],
        verify: () => {
          verified = true;
          return true;
        },
      };

      await executor.run(recipe);
      expect(verified).toBe(true);
    });

    it("fails when verification returns false", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", delay: 10 }],
        verify: () => false,
      };

      const result = await executor.run(recipe);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("verification failed");
    });

    it("emits bus events during execution", async () => {
      const events: string[] = [];
      bus.on("recipe.started", () => events.push("started"));
      bus.on("recipe.step", () => events.push("step"));
      bus.on("recipe.completed", () => events.push("completed"));

      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", delay: 10 }],
      };

      await executor.run(recipe);
      expect(events).toEqual(["started", "step", "completed"]);
    });

    it("emits failure events", async () => {
      const events: string[] = [];
      bus.on("recipe.failed", () => events.push("failed"));

      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", expect: /nope/, timeout: 50 }],
      };

      await executor.run(recipe);
      expect(events).toContain("failed");
    });

    it("matches pattern from output fed during step", async () => {
      const recipe: Recipe = {
        name: "test",
        steps: [{ send: "go", expect: /done/, timeout: 1000 }],
      };

      // Feed matching output shortly after run starts
      const runPromise = executor.run(recipe);
      setTimeout(() => executor.feedOutput("done"), 20);

      const result = await runPromise;
      expect(result.ok).toBe(true);
    });
  });
});
