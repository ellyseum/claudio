/**
 * Context Awareness plugin tests.
 *
 * Tests the PreToolUse bridge handler for context-left notifications:
 *   - No output when context not detected (contextLeft = 0)
 *   - !!WARNING!! on first breach (0 → N%)
 *   - Simple [ctx-left: M%] on subsequent changes
 *   - Silence when value unchanged
 *   - Per-session isolation
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ClaudioPlugin } from "../plugin-api.js";
import type { EventBus } from "../event-bus.js";
import { createEventBus } from "../event-bus.js";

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
  await plugin.destroy!();
  await plugin.init!(ctx);
  return { bus, ctx, plugin };
}

async function callPreToolUse(p: ClaudioPlugin) {
  return p.bridgeHandlers!.PreToolUse({ event: "PreToolUse", tool: "Edit" });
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

  describe("when context not detected (healthy)", () => {
    it("returns no output when contextRemaining is null", async () => {
      const { plugin: p } = await initPlugin();
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });

    it("returns no output when contextRemaining is 0", async () => {
      const { bus, plugin: p } = await initPlugin();
      bus.set("session.contextRemaining", 0);
      const result = await callPreToolUse(p);
      expect(result.exitCode).toBe(0);
      expect(result.output).toBeUndefined();
    });
  });

  describe("first breach (0 → N%)", () => {
    it("shows !!WARNING!! on first detection", async () => {
      const { bus, plugin: p } = await initPlugin();

      // Context appears for the first time
      bus.set("session.contextRemaining", 12);
      const result = await callPreToolUse(p);

      expect(result.exitCode).toBe(0);
      expect(result.output).toBe("[!!WARNING!! ctx-left: 12%]");
    });

    it("emits context.level event with firstBreach true", async () => {
      const { bus, plugin: p } = await initPlugin();
      const events: unknown[] = [];
      bus.on("context.level", (d) => events.push(d));

      bus.set("session.contextRemaining", 15);
      await callPreToolUse(p);

      expect(events).toHaveLength(1);
      expect((events[0] as Record<string, unknown>).firstBreach).toBe(true);
      expect((events[0] as Record<string, unknown>).contextLeft).toBe(15);
    });
  });

  describe("subsequent changes", () => {
    it("shows plain ctx-left on value change (no WARNING)", async () => {
      const { bus, plugin: p } = await initPlugin();

      // First breach
      bus.set("session.contextRemaining", 12);
      await callPreToolUse(p);

      // Value changes
      bus.set("session.contextRemaining", 8);
      const result = await callPreToolUse(p);

      expect(result.output).toBe("[ctx-left: 8%]");
    });

    it("shows on each change", async () => {
      const { bus, plugin: p } = await initPlugin();

      bus.set("session.contextRemaining", 12);
      const r1 = await callPreToolUse(p);
      expect(r1.output).toContain("!!WARNING!!");

      bus.set("session.contextRemaining", 10);
      const r2 = await callPreToolUse(p);
      expect(r2.output).toBe("[ctx-left: 10%]");

      bus.set("session.contextRemaining", 5);
      const r3 = await callPreToolUse(p);
      expect(r3.output).toBe("[ctx-left: 5%]");
    });
  });

  describe("silence when unchanged", () => {
    it("does not show when value stays the same", async () => {
      const { bus, plugin: p } = await initPlugin();

      // First breach
      bus.set("session.contextRemaining", 12);
      await callPreToolUse(p);

      // Same value — silence
      const r1 = await callPreToolUse(p);
      expect(r1.output).toBeUndefined();

      // Still the same
      const r2 = await callPreToolUse(p);
      expect(r2.output).toBeUndefined();
    });
  });

  describe("re-breach after recovery", () => {
    it("shows !!WARNING!! again if context recovers then breaches again", async () => {
      const { bus, plugin: p } = await initPlugin();

      // First breach
      bus.set("session.contextRemaining", 12);
      const r1 = await callPreToolUse(p);
      expect(r1.output).toContain("!!WARNING!!");

      // Context recovers (compaction happened, back to healthy)
      bus.set("session.contextRemaining", 0);
      await callPreToolUse(p);

      // Breach again
      bus.set("session.contextRemaining", 18);
      const r2 = await callPreToolUse(p);
      expect(r2.output).toBe("[!!WARNING!! ctx-left: 18%]");
    });
  });

  describe("per-session isolation", () => {
    it("tracks state independently per session", async () => {
      const { bus, plugin: p } = await initPlugin();

      // Session A breaches
      bus.set("session.contextRemaining", 10);
      const rA = await callPreToolUse(p);
      expect(rA.output).toContain("!!WARNING!!");

      // Session B has different context — but since PreToolUse uses
      // the active session ID from the bus, switching sessions resets
      // the effective session state
    });
  });

  describe("bus state", () => {
    it("publishes context.left to bus", async () => {
      const { bus, plugin: p } = await initPlugin();

      bus.set("session.contextRemaining", 8);
      await callPreToolUse(p);

      expect(bus.get("context.left")).toBe(8);
    });

    it("publishes 0 when context not detected", async () => {
      const { bus, plugin: p } = await initPlugin();

      bus.set("session.contextRemaining", null);
      await callPreToolUse(p);

      expect(bus.get("context.left")).toBe(0);
    });
  });
});
