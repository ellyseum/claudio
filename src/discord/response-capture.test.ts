import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createEventBus } from "../event-bus.js";
import { ResponseCapture } from "./response-capture.js";
import type { ReplyTarget } from "./response-capture.js";

describe("ResponseCapture", () => {
  let bus: ReturnType<typeof createEventBus>;
  let capture: ResponseCapture;

  beforeEach(() => {
    vi.useFakeTimers();
    bus = createEventBus();
    capture = new ResponseCapture(bus);
  });

  afterEach(() => {
    capture.destroy();
    vi.useRealTimers();
  });

  function mockTarget(): ReplyTarget & { calls: unknown[][] } {
    const calls: unknown[][] = [];
    return {
      calls,
      async reply(embeds) {
        calls.push(embeds);
      },
    };
  }

  it("captures next session.message and replies", async () => {
    const target = mockTarget();
    capture.startCapture(target);

    bus.emit("session.message", "Hello from Claude");

    // Give the listener a tick
    await vi.advanceTimersByTimeAsync(10);

    expect(target.calls).toHaveLength(1);
    const embed = (target.calls[0] as unknown[])[0] as { description: string };
    expect(embed.description).toBe("Hello from Claude");
  });

  it("truncates long messages to 1900 chars", async () => {
    const target = mockTarget();
    capture.startCapture(target);

    const long = "x".repeat(2000);
    bus.emit("session.message", long);

    await vi.advanceTimersByTimeAsync(10);

    expect(target.calls).toHaveLength(1);
    const embed = (target.calls[0] as unknown[])[0] as { description: string };
    expect(embed.description.length).toBeLessThanOrEqual(1900);
  });

  it("times out after 120s with no response message", async () => {
    const target = mockTarget();
    capture.startCapture(target);

    // No session.message emitted
    await vi.advanceTimersByTimeAsync(121_000);

    expect(target.calls).toHaveLength(1);
    const embed = (target.calls[0] as unknown[])[0] as { description: string };
    expect(embed.description).toContain("no response");
  });

  it("new capture cancels previous one", async () => {
    const target1 = mockTarget();
    const target2 = mockTarget();

    capture.startCapture(target1);
    capture.startCapture(target2);

    bus.emit("session.message", "Reply for target2");

    await vi.advanceTimersByTimeAsync(10);

    // target1 should NOT have received a reply (cancelled)
    expect(target1.calls).toHaveLength(0);
    // target2 should have the reply
    expect(target2.calls).toHaveLength(1);
  });

  it("ignores empty messages", async () => {
    const target = mockTarget();
    capture.startCapture(target);

    bus.emit("session.message", "");
    bus.emit("session.message", undefined);

    await vi.advanceTimersByTimeAsync(10);

    // Neither should have triggered a reply
    expect(target.calls).toHaveLength(0);
  });

  it("destroy cancels pending capture", async () => {
    const target = mockTarget();
    capture.startCapture(target);
    capture.destroy();

    bus.emit("session.message", "Too late");
    await vi.advanceTimersByTimeAsync(121_000);

    expect(target.calls).toHaveLength(0);
  });
});
