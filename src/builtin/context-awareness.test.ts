/**
 * Context Awareness plugin tests.
 *
 * Tests the PreToolUse bridge handler for context-left notifications:
 *   - No output when context not detected (contextLeft = 0)
 *   - !!WARNING!! on first breach (0 → N%)
 *   - Simple [ctx-left: M%] on subsequent changes
 *   - Silence when value unchanged
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { EventBus } from "../event-bus.js";
import { createEventBus } from "../event-bus.js";
import plugin from "./context-awareness.js";

function makeBus(): EventBus { return createEventBus(); }

function makeCtx(bus: EventBus, flags: Record<string, unknown> = {}) {
  return { write: vi.fn(), profile: "test", pid: 1234, cwd: "/tmp/test", bus, flags, args: [] };
}

async function initPlugin(flags: Record<string, unknown> = {}) {
  const bus = makeBus();
  const ctx = makeCtx(bus, flags);
  await plugin.destroy!();
  await plugin.init!(ctx);
  return { bus, ctx, plugin };
}

async function fire(p = plugin) {
  return p.bridgeHandlers!.PreToolUse({ event: "PreToolUse", tool: "Edit" });
}

describe("context-awareness plugin", () => {
  beforeEach(async () => { await plugin.destroy!(); });

  it("returns no output when disabled", async () => {
    const { plugin: p } = await initPlugin({ "--no-context-warnings": true });
    expect((await fire(p)).output).toBeUndefined();
  });

  it("returns no output when context not detected", async () => {
    const { plugin: p } = await initPlugin();
    expect((await fire(p)).output).toBeUndefined();
  });

  it("shows !!WARNING!! on first breach (0 → N%)", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 12);
    expect((await fire(p)).output).toBe("[!!WARNING!! ctx-left: 12%]");
  });

  it("shows plain ctx-left on subsequent changes", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 12);
    await fire(p);
    bus.set("session.contextRemaining", 8);
    expect((await fire(p)).output).toBe("[ctx-left: 8%]");
  });

  it("is silent when value unchanged", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 12);
    await fire(p);
    expect((await fire(p)).output).toBeUndefined();
    expect((await fire(p)).output).toBeUndefined();
  });

  it("shows !!WARNING!! again after recovery and re-breach", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 12);
    await fire(p);
    bus.set("session.contextRemaining", 0);
    await fire(p);
    bus.set("session.contextRemaining", 18);
    expect((await fire(p)).output).toBe("[!!WARNING!! ctx-left: 18%]");
  });

  it("publishes context.left to bus", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 8);
    await fire(p);
    expect(bus.get("context.left")).toBe(8);
  });

  it("emits context.level event with firstBreach flag", async () => {
    const { bus, plugin: p } = await initPlugin();
    const events: unknown[] = [];
    bus.on("context.level", (d) => events.push(d));
    bus.set("session.contextRemaining", 15);
    await fire(p);
    expect(events).toHaveLength(1);
    expect((events[0] as Record<string, unknown>).firstBreach).toBe(true);
  });

  it("shows on each change", async () => {
    const { bus, plugin: p } = await initPlugin();
    bus.set("session.contextRemaining", 12);
    expect((await fire(p)).output).toContain("!!WARNING!!");
    bus.set("session.contextRemaining", 10);
    expect((await fire(p)).output).toBe("[ctx-left: 10%]");
    bus.set("session.contextRemaining", 5);
    expect((await fire(p)).output).toBe("[ctx-left: 5%]");
  });
});
