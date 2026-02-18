/**
 * Context Awareness plugin tests.
 *
 * Tests the PreToolUse bridge handler for graduated context warnings:
 *   - Healthy (>25%): no output
 *   - Low (15-25%): warn on crossing + every 10th tool call
 *   - Critical (<15%): warn every tool call
 *   - Null context: no output
 *   - Flag overrides: custom thresholds, disabled
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ClaudioPlugin } from "../plugin-api.js";
import type { EventBus } from "../event-bus.js";
import { createEventBus } from "../event-bus.js";

// Import the plugin
import plugin from "./context-awareness.js";

// ── Helpers ──────────────────────────────────────────────────────────

function makeBus(): EventBus {
  return createEventBus();
}

function makeCtx(bus: EventBus, flags: Record<string, unknown> = {}) {
  return {
    write: vi.fn(),
    profile: "test",
    pid: 1234,
    cwd: "/tmp/test",
    bus,
    flags,
    args: [],
  };
}

async function initPlugin(flags: Record<string, unknown> = {}) {
  const bus = makeBus();
  const ctx = makeCtx(bus, flags);
  // Re-import to get a fresh module state — but since we're testing the
  // exported default, we need to call init/destroy to reset state.
  await plugin.destroy!();
  await plugin.init!(ctx);
  return { bus, ctx, plugin };
}

async function callPreToolUse(p: ClaudioPlugin, sessionId = "main", tool = "Edit") {
  return p.bridgeHandlers!.PreToolUse({ event: "PreToolUse", tool, sessionId });
}

// ── Tests ────────────────────────────────────────────────────────────

describe("context-awareness plugin", () => {
  beforeEach(async () => {
    await plugin.destroy!();
  });

  describe("when disabled", () => {
    it("returns exitCode 0 with no output", async () => {
      const { plugin: p } = await initPlugin({ "--no-context-warnings": true });
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });
  });

  describe("when context is null (not yet reported)", () => {
    it("returns no output", async () => {
      const { plugin: p } = await initPlugin();
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });
  });

  describe("healthy context (>25%)", () => {
    it("returns no output at 50%", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 50);
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });

    it("returns no output at 26%", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 26);
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });
  });

  describe("low context (15-25%)", () => {
    it("warns on first crossing into low", async () => {
      const { bus, plugin: p } = await initPlugin();

      // Start healthy
      bus.set("session.contextRemaining", 50);
      await callPreToolUse(p);

      // Cross into low
      bus.set("session.contextRemaining", 20);
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("[CTX 20%]");
      expect(result.output).toContain("checkpoint");
    });

    it("does not warn again immediately after first crossing", async () => {
      const { bus, plugin: p } = await initPlugin();

      // Cross into low
      bus.set("session.contextRemaining", 50);
      await callPreToolUse(p); // healthy
      bus.set("session.contextRemaining", 20);
      await callPreToolUse(p); // first warn

      // Next call — should NOT warn (not 10th)
      const result = await callPreToolUse(p);
      expect(result.output).toBeUndefined();
    });

    it("warns every 10th tool call while low", async () => {
      const { bus, plugin: p } = await initPlugin();

      bus.set("session.contextRemaining", 50);
      await callPreToolUse(p); // call 1: healthy

      bus.set("session.contextRemaining", 20);
      await callPreToolUse(p); // call 2: first crossing warn

      // Calls 3-10: no warn (except on 10th tool call)
      for (let i = 3; i < 10; i++) {
        const r = await callPreToolUse(p);
        expect(r.output).toBeUndefined();
      }

      // Call 10: should warn (toolCallCount=10, 10%10=0)
      const result = await callPreToolUse(p);
      expect(result.output).toContain("[CTX 20%]");
    });
  });

  describe("critical context (<15%)", () => {
    it("warns with critical message", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 8);
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain("[CTX 8%!]");
      expect(result.output).toContain("CRITICAL");
    });

    it("warns on every tool call", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 5);

      const r1 = await callPreToolUse(p);
      expect(r1.output).toContain("CRITICAL");

      const r2 = await callPreToolUse(p);
      expect(r2.output).toContain("CRITICAL");

      const r3 = await callPreToolUse(p);
      expect(r3.output).toContain("CRITICAL");
    });
  });

  describe("level transitions", () => {
    it("transitions healthy → low → critical → healthy", async () => {
      const { bus, plugin: p } = await initPlugin();
      const levels: string[] = [];
      bus.on("context.level", (data: unknown) => {
        const d = data as { level: string };
        levels.push(d.level);
      });

      bus.set("session.contextRemaining", 50);
      await callPreToolUse(p);

      bus.set("session.contextRemaining", 20);
      await callPreToolUse(p);

      bus.set("session.contextRemaining", 5);
      await callPreToolUse(p);

      bus.set("session.contextRemaining", 60);
      await callPreToolUse(p);

      expect(levels).toEqual(["low", "critical", "healthy"]);
    });

    it("publishes level to bus", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 10);
      await callPreToolUse(p);
      expect(bus.get("context.level")).toBe("critical");
    });
  });

  describe("custom thresholds", () => {
    it("respects --context-warn-pct", async () => {
      const { bus, plugin: p } = await initPlugin({ "--context-warn-pct": 40 });

      bus.set("session.contextRemaining", 35);
      const result = await callPreToolUse(p);
      expect(result.output).toContain("[CTX 35%]");
    });

    it("respects --context-critical-pct", async () => {
      const { bus, plugin: p } = await initPlugin({ "--context-critical-pct": 20 });

      bus.set("session.contextRemaining", 18);
      const result = await callPreToolUse(p);
      expect(result.output).toContain("CRITICAL");
    });
  });

  describe("per-session state isolation", () => {
    it("tracks tool calls independently per session", async () => {
      const { bus, plugin: p } = await initPlugin();

      // Session A goes critical
      bus.set("sessions.session-a.state", { contextRemaining: 5 });
      bus.set("session.contextRemaining", 5);
      const rA = await callPreToolUse(p, "session-a");
      expect(rA.output).toContain("CRITICAL");

      // Session B is healthy (different context state)
      bus.set("sessions.session-b.state", { contextRemaining: 80 });
      bus.set("session.contextRemaining", 80);
      const rB = await callPreToolUse(p, "session-b");
      expect(rB.output).toBeUndefined();
    });
  });
});
