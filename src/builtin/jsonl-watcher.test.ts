/**
 * JSONL Watcher plugin tests.
 *
 * Tests line parsing (each event type), streaming de-duplication,
 * state tracking, and plugin lifecycle.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { createEventBus } from "../event-bus.js";
import { parseLine } from "./jsonl-watcher.js";
import plugin from "./jsonl-watcher.js";

// ── Helpers ──────────────────────────────────────────────────────────

function makeBus() {
  return createEventBus();
}

function makeState() {
  return {
    filePath: null as string | null,
    watcher: null as unknown,
    pollTimer: null as unknown,
    lastOffset: 0,
    lastMessageId: null as string | null,
    contextSize: 0,
    outputTokens: 0,
    model: "",
    speed: "standard",
    turnCount: 0,
    compactionCount: 0,
  };
}

function makeCtx(bus = makeBus(), flags: Record<string, unknown> = {}) {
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

// ── parseLine tests ─────────────────────────────────────────────────

describe("jsonl-watcher parseLine", () => {
  describe("assistant messages with usage", () => {
    it("emits jsonl.usage and sets bus state", () => {
      const bus = makeBus();
      const state = makeState();
      const emitted: unknown[] = [];
      bus.on("jsonl.usage", (d) => emitted.push(d));

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_001",
          model: "claude-opus-4-6",
          usage: {
            input_tokens: 5000,
            cache_creation_input_tokens: 1000,
            cache_read_input_tokens: 2000,
            output_tokens: 500,
          },
          content: [{ type: "text", text: "Hello" }],
        },
      });

      parseLine(line, state, bus);

      expect(emitted).toHaveLength(1);
      const usage = emitted[0] as Record<string, unknown>;
      expect(usage.inputTokens).toBe(5000);
      expect(usage.cacheCreation).toBe(1000);
      expect(usage.cacheRead).toBe(2000);
      expect(usage.outputTokens).toBe(500);
      expect(usage.total).toBe(8000); // 5000 + 1000 + 2000
      expect(usage.pct).toBe(96); // (1 - 8000/200000) * 100

      expect(bus.get("jsonl.contextSize")).toBe(8000);
      expect(bus.get("jsonl.contextPct")).toBe(96);
      expect(bus.get("jsonl.outputTokens")).toBe(500);
      expect(bus.get("jsonl.turnCount")).toBe(1);
      expect(bus.get("jsonl.model")).toBe("claude-opus-4-6");

      expect(state.turnCount).toBe(1);
      expect(state.outputTokens).toBe(500);
      expect(state.contextSize).toBe(8000);
    });

    it("accumulates output tokens across turns", () => {
      const bus = makeBus();
      const state = makeState();

      const makeTurn = (id: string, output: number) => JSON.stringify({
        type: "assistant",
        message: {
          id,
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: output },
          content: [],
        },
      });

      parseLine(makeTurn("msg_001", 100), state, bus);
      parseLine(makeTurn("msg_002", 200), state, bus);

      expect(state.outputTokens).toBe(300);
      expect(state.turnCount).toBe(2);
      expect(bus.get("jsonl.outputTokens")).toBe(300);
    });
  });

  describe("streaming fragment de-duplication", () => {
    it("skips duplicate message IDs", () => {
      const bus = makeBus();
      const state = makeState();
      const emitted: unknown[] = [];
      bus.on("jsonl.usage", (d) => emitted.push(d));

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_dup",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [],
        },
      });

      parseLine(line, state, bus);
      parseLine(line, state, bus); // duplicate
      parseLine(line, state, bus); // duplicate

      expect(emitted).toHaveLength(1);
      expect(state.turnCount).toBe(1);
      expect(state.outputTokens).toBe(50);
    });

    it("processes different message IDs", () => {
      const bus = makeBus();
      const state = makeState();
      const emitted: unknown[] = [];
      bus.on("jsonl.usage", (d) => emitted.push(d));

      const make = (id: string) => JSON.stringify({
        type: "assistant",
        message: {
          id,
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [],
        },
      });

      parseLine(make("msg_a"), state, bus);
      parseLine(make("msg_b"), state, bus);

      expect(emitted).toHaveLength(2);
      expect(state.turnCount).toBe(2);
    });
  });

  describe("model change tracking", () => {
    it("emits jsonl.modelChanged on model swap", () => {
      const bus = makeBus();
      const state = makeState();
      const changes: unknown[] = [];
      bus.on("jsonl.modelChanged", (d) => changes.push(d));

      const make = (id: string, model: string) => JSON.stringify({
        type: "assistant",
        message: {
          id,
          model,
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [],
        },
      });

      parseLine(make("msg_1", "claude-opus-4-6"), state, bus);
      expect(changes).toHaveLength(0); // First model set, no "from" to report

      parseLine(make("msg_2", "claude-sonnet-4-6"), state, bus);
      expect(changes).toHaveLength(1);
      expect(changes[0]).toEqual({ from: "claude-opus-4-6", to: "claude-sonnet-4-6" });
      expect(bus.get("jsonl.model")).toBe("claude-sonnet-4-6");
    });

    it("does not emit when model stays the same", () => {
      const bus = makeBus();
      const state = makeState();
      const changes: unknown[] = [];
      bus.on("jsonl.modelChanged", (d) => changes.push(d));

      const make = (id: string) => JSON.stringify({
        type: "assistant",
        message: {
          id,
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [],
        },
      });

      parseLine(make("msg_1"), state, bus);
      parseLine(make("msg_2"), state, bus);
      expect(changes).toHaveLength(0);
    });
  });

  describe("speed tracking", () => {
    it("sets speed on bus", () => {
      const bus = makeBus();
      const state = makeState();

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_fast",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50, speed: "fast" },
          content: [],
        },
      });

      parseLine(line, state, bus);
      expect(bus.get("jsonl.speed")).toBe("fast");
      expect(state.speed).toBe("fast");
    });
  });

  describe("tool call detection", () => {
    it("emits jsonl.toolUse for tool_use content blocks", () => {
      const bus = makeBus();
      const state = makeState();
      const tools: unknown[] = [];
      bus.on("jsonl.toolUse", (d) => tools.push(d));

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_tools",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [
            { type: "text", text: "Let me read that file." },
            { type: "tool_use", name: "Read", id: "tu_001" },
            { type: "tool_use", name: "Grep", id: "tu_002" },
          ],
        },
      });

      parseLine(line, state, bus);
      expect(tools).toHaveLength(2);
      expect(tools[0]).toEqual({ name: "Read", id: "tu_001" });
      expect(tools[1]).toEqual({ name: "Grep", id: "tu_002" });
    });

    it("emits planMode.entered for EnterPlanMode", () => {
      const bus = makeBus();
      const state = makeState();
      const events: unknown[] = [];
      bus.on("jsonl.planMode.entered", (d) => events.push(d));

      const line = JSON.stringify({
        type: "assistant",
        timestamp: "2026-02-17T10:00:00Z",
        message: {
          id: "msg_plan",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [
            { type: "tool_use", name: "EnterPlanMode", id: "tu_plan" },
          ],
        },
      });

      parseLine(line, state, bus);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ timestamp: "2026-02-17T10:00:00Z" });
    });

    it("emits planMode.exiting for ExitPlanMode", () => {
      const bus = makeBus();
      const state = makeState();
      const events: unknown[] = [];
      bus.on("jsonl.planMode.exiting", (d) => events.push(d));

      const line = JSON.stringify({
        type: "assistant",
        timestamp: "2026-02-17T10:05:00Z",
        message: {
          id: "msg_exit",
          model: "claude-opus-4-6",
          usage: { input_tokens: 100, output_tokens: 50 },
          content: [
            { type: "tool_use", name: "ExitPlanMode", id: "tu_exit" },
          ],
        },
      });

      parseLine(line, state, bus);
      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({ timestamp: "2026-02-17T10:05:00Z" });
    });
  });

  describe("interrupt detection", () => {
    it("detects response interrupt (string content)", () => {
      const bus = makeBus();
      const state = makeState();
      const interrupts: unknown[] = [];
      bus.on("jsonl.interrupted", (d) => interrupts.push(d));

      const line = JSON.stringify({
        type: "user",
        timestamp: "2026-02-17T10:00:00Z",
        message: {
          content: "[Request interrupted by user]",
        },
      });

      parseLine(line, state, bus);
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0]).toEqual({
        type: "response",
        timestamp: "2026-02-17T10:00:00Z",
      });
      expect(bus.get("jsonl.lastInterrupt")).toBe("2026-02-17T10:00:00Z");
    });

    it("detects tool_use interrupt (string content)", () => {
      const bus = makeBus();
      const state = makeState();
      const interrupts: unknown[] = [];
      bus.on("jsonl.interrupted", (d) => interrupts.push(d));

      const line = JSON.stringify({
        type: "user",
        timestamp: "2026-02-17T10:01:00Z",
        message: {
          content: "[Request interrupted by user for tool use]",
        },
      });

      parseLine(line, state, bus);
      expect(interrupts).toHaveLength(1);
      expect((interrupts[0] as Record<string, unknown>).type).toBe("tool_use");
    });

    it("detects interrupt in array content", () => {
      const bus = makeBus();
      const state = makeState();
      const interrupts: unknown[] = [];
      bus.on("jsonl.interrupted", (d) => interrupts.push(d));

      const line = JSON.stringify({
        type: "user",
        timestamp: "2026-02-17T10:02:00Z",
        message: {
          content: [
            { type: "text", text: "some context" },
            { type: "text", text: "[Request interrupted by user]" },
          ],
        },
      });

      parseLine(line, state, bus);
      expect(interrupts).toHaveLength(1);
    });

    it("does not fire on normal user messages", () => {
      const bus = makeBus();
      const state = makeState();
      const interrupts: unknown[] = [];
      bus.on("jsonl.interrupted", (d) => interrupts.push(d));

      const line = JSON.stringify({
        type: "user",
        message: { content: "Please fix the bug" },
      });

      parseLine(line, state, bus);
      expect(interrupts).toHaveLength(0);
    });
  });

  describe("compaction detection", () => {
    it("emits jsonl.compacted and increments counter", () => {
      const bus = makeBus();
      const state = makeState();
      const compactions: unknown[] = [];
      bus.on("jsonl.compacted", (d) => compactions.push(d));

      const line = JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-02-17T10:00:00Z",
        compactMetadata: {
          trigger: "auto",
          preTokens: 180000,
        },
      });

      parseLine(line, state, bus);
      expect(compactions).toHaveLength(1);
      expect(compactions[0]).toEqual({
        trigger: "auto",
        preTokens: 180000,
        timestamp: "2026-02-17T10:00:00Z",
      });
      expect(state.compactionCount).toBe(1);
      expect(bus.get("jsonl.compactionCount")).toBe(1);
    });

    it("increments compaction count on each occurrence", () => {
      const bus = makeBus();
      const state = makeState();

      const line = JSON.stringify({
        type: "system",
        subtype: "compact_boundary",
        timestamp: "2026-02-17T10:00:00Z",
        compactMetadata: { trigger: "auto" },
      });

      parseLine(line, state, bus);
      parseLine(line, state, bus);
      expect(state.compactionCount).toBe(2);
    });
  });

  describe("turn duration", () => {
    it("emits jsonl.turnComplete", () => {
      const bus = makeBus();
      const state = makeState();
      const turns: unknown[] = [];
      bus.on("jsonl.turnComplete", (d) => turns.push(d));

      const line = JSON.stringify({
        type: "system",
        subtype: "turn_duration",
        durationMs: 4500,
        timestamp: "2026-02-17T10:00:00Z",
      });

      parseLine(line, state, bus);
      expect(turns).toHaveLength(1);
      expect(turns[0]).toEqual({
        durationMs: 4500,
        timestamp: "2026-02-17T10:00:00Z",
      });
    });
  });

  describe("edge cases", () => {
    it("ignores empty lines", () => {
      const bus = makeBus();
      const state = makeState();
      parseLine("", state, bus);
      parseLine("  ", state, bus);
      expect(state.turnCount).toBe(0);
    });

    it("ignores malformed JSON", () => {
      const bus = makeBus();
      const state = makeState();
      parseLine("{broken json", state, bus);
      expect(state.turnCount).toBe(0);
    });

    it("handles missing usage fields gracefully", () => {
      const bus = makeBus();
      const state = makeState();

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_sparse",
          model: "claude-opus-4-6",
          usage: {},
          content: [],
        },
      });

      parseLine(line, state, bus);
      expect(state.turnCount).toBe(1);
      expect(state.contextSize).toBe(0);
      expect(bus.get("jsonl.contextPct")).toBe(100);
    });

    it("handles unknown model with default context window", () => {
      const bus = makeBus();
      const state = makeState();

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_unknown",
          model: "claude-future-9000",
          usage: { input_tokens: 100000, output_tokens: 500 },
          content: [],
        },
      });

      parseLine(line, state, bus);
      // Default window = 200000, so 100000/200000 = 50%
      expect(bus.get("jsonl.contextPct")).toBe(50);
    });

    it("clamps context pct to 0 minimum", () => {
      const bus = makeBus();
      const state = makeState();

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_over",
          model: "claude-opus-4-6",
          usage: { input_tokens: 250000, output_tokens: 500 },
          content: [],
        },
      });

      parseLine(line, state, bus);
      expect(bus.get("jsonl.contextPct")).toBe(0); // not negative
    });

    it("contextSize emitted via event includes model", () => {
      const bus = makeBus();
      const state = makeState();
      const sizes: unknown[] = [];
      bus.on("jsonl.contextSize", (d) => sizes.push(d));

      const line = JSON.stringify({
        type: "assistant",
        message: {
          id: "msg_ctx",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 5000, output_tokens: 100 },
          content: [],
        },
      });

      parseLine(line, state, bus);
      expect(sizes).toHaveLength(1);
      expect((sizes[0] as Record<string, unknown>).model).toBe("claude-sonnet-4-6");
    });
  });
});

// ── Bridge handler tests ─────────────────────────────────────────────

describe("jsonl-watcher bridge handlers", () => {
  beforeEach(async () => {
    await plugin.destroy!();
  });

  async function initPlugin(flags: Record<string, unknown> = {}) {
    const bus = makeBus();
    const ctx = makeCtx(bus, flags);
    await plugin.destroy!();
    await plugin.init!(ctx);
    return { bus, ctx };
  }

  describe("PreToolUse on EnterPlanMode", () => {
    it("sets session.planMode to true", async () => {
      const { bus } = await initPlugin();

      const result = await plugin.bridgeHandlers!.PreToolUse({
        event: "PreToolUse",
        tool: "EnterPlanMode",
      });

      expect(result.exitCode).toBe(0);
      expect(bus.get("session.planMode")).toBe(true);
    });

    it("emits jsonl.planMode.entered", async () => {
      const { bus } = await initPlugin();
      const events: unknown[] = [];
      bus.on("jsonl.planMode.entered", (d) => events.push(d));

      await plugin.bridgeHandlers!.PreToolUse({
        event: "PreToolUse",
        tool: "EnterPlanMode",
      });

      expect(events).toHaveLength(1);
      expect(events[0]).toHaveProperty("timestamp");
    });

    it("ignores other tools", async () => {
      const { bus } = await initPlugin();

      await plugin.bridgeHandlers!.PreToolUse({
        event: "PreToolUse",
        tool: "Read",
      });

      expect(bus.get("session.planMode")).toBeUndefined();
    });
  });

  describe("PostToolUse on ExitPlanMode", () => {
    it("captures plan content from input", async () => {
      const { bus } = await initPlugin();
      const events: unknown[] = [];
      bus.on("session.planReady", (d) => events.push(d));

      const planText = "# My Plan\n\n## Steps\n\n1. Do the thing";
      const result = await plugin.bridgeHandlers!.PostToolUse({
        event: "PostToolUse",
        tool: "ExitPlanMode",
        input: JSON.stringify({ plan: planText }),
      });

      expect(result.exitCode).toBe(0);
      expect(bus.get("session.plan")).toBe(planText);
      expect(bus.get("session.planMode")).toBe(false);
      expect(events).toHaveLength(1);
      expect((events[0] as Record<string, unknown>).plan).toBe(planText);
    });

    it("handles input without plan field gracefully", async () => {
      const { bus } = await initPlugin();

      await plugin.bridgeHandlers!.PostToolUse({
        event: "PostToolUse",
        tool: "ExitPlanMode",
        input: JSON.stringify({ allowedPrompts: [] }),
      });

      expect(bus.get("session.plan")).toBeUndefined();
    });

    it("handles malformed input gracefully", async () => {
      const { bus } = await initPlugin();

      await plugin.bridgeHandlers!.PostToolUse({
        event: "PostToolUse",
        tool: "ExitPlanMode",
        input: "not json",
      });

      expect(bus.get("session.plan")).toBeUndefined();
    });

    it("ignores other tools", async () => {
      const { bus } = await initPlugin();

      await plugin.bridgeHandlers!.PostToolUse({
        event: "PostToolUse",
        tool: "Bash",
        input: JSON.stringify({ command: "ls" }),
      });

      expect(bus.get("session.plan")).toBeUndefined();
    });

    it("handles missing input gracefully", async () => {
      const { bus } = await initPlugin();

      await plugin.bridgeHandlers!.PostToolUse({
        event: "PostToolUse",
        tool: "ExitPlanMode",
      });

      expect(bus.get("session.plan")).toBeUndefined();
    });
  });
});

// ── Plugin lifecycle tests ──────────────────────────────────────────

describe("jsonl-watcher plugin metadata", () => {
  it("has correct name and priority", () => {
    expect(plugin.name).toBe("jsonl-watcher");
    expect(plugin.order?.priority).toBe(-45);
    expect(plugin.order?.after).toContain("session-parser");
  });

  it("has --no-jsonl-watch flag", () => {
    const flag = plugin.flags?.find(f => f.name === "--no-jsonl-watch");
    expect(flag).toBeDefined();
    expect(flag!.type).toBe("boolean");
    expect(flag!.default).toBe(false);
  });

  it("skips init when disabled via flag", async () => {
    const bus = makeBus();
    const ctx = makeCtx(bus, { "--no-jsonl-watch": true });

    await plugin.destroy!();
    await plugin.init!(ctx);

    // No session states should be created, no bus listeners added
    // (we can't inspect internals, but it should not throw)
    await plugin.destroy!();
  });

  it("cleans up on destroy", async () => {
    await plugin.destroy!();
    // Should not throw even when called with no prior init
  });
});
