import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { RateLimiter, type DiscordEmbed, type SendFn } from "./rate-limiter.js";

describe("RateLimiter", () => {
  let sendFn: ReturnType<typeof vi.fn<SendFn>>;
  let limiter: RateLimiter;

  beforeEach(() => {
    vi.useFakeTimers();
    sendFn = vi.fn<SendFn>().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function embed(title: string): DiscordEmbed {
    return { title };
  }

  it("batches embeds within the batch window", async () => {
    limiter = new RateLimiter(sendFn, { batchWindow: 3000, minInterval: 0 });

    limiter.enqueue(embed("a"));
    limiter.enqueue(embed("b"));
    limiter.enqueue(embed("c"));

    // Not sent yet
    expect(sendFn).not.toHaveBeenCalled();

    // Advance past batch window
    await vi.advanceTimersByTimeAsync(3100);

    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([embed("a"), embed("b"), embed("c")]);
  });

  it("flushes immediately at max batch size", async () => {
    limiter = new RateLimiter(sendFn, { maxBatch: 3, minInterval: 0, batchWindow: 10000 });

    limiter.enqueue(embed("a"));
    limiter.enqueue(embed("b"));
    limiter.enqueue(embed("c")); // hits max

    await vi.advanceTimersByTimeAsync(10);

    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([embed("a"), embed("b"), embed("c")]);
  });

  it("enforces minimum interval between sends", async () => {
    limiter = new RateLimiter(sendFn, { minInterval: 2000, batchWindow: 100, maxBatch: 10 });

    limiter.enqueue(embed("first"));
    await vi.advanceTimersByTimeAsync(200);
    expect(sendFn).toHaveBeenCalledTimes(1);

    // Second batch immediately after
    limiter.enqueue(embed("second"));
    await vi.advanceTimersByTimeAsync(200);
    // Should not have sent yet — minimum interval not elapsed
    expect(sendFn).toHaveBeenCalledTimes(1);

    // Advance past min interval
    await vi.advanceTimersByTimeAsync(2000);
    expect(sendFn).toHaveBeenCalledTimes(2);
    expect(sendFn).toHaveBeenLastCalledWith([embed("second")]);
  });

  it("flush() sends immediately and clears timers", async () => {
    limiter = new RateLimiter(sendFn, { batchWindow: 10000, minInterval: 0 });

    limiter.enqueue(embed("urgent"));
    expect(sendFn).not.toHaveBeenCalled();

    await limiter.flush();
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([embed("urgent")]);
  });

  it("flush() is a no-op when queue is empty", async () => {
    limiter = new RateLimiter(sendFn);
    await limiter.flush();
    expect(sendFn).not.toHaveBeenCalled();
  });

  it("resets batch timer on new enqueue", async () => {
    limiter = new RateLimiter(sendFn, { batchWindow: 1000, minInterval: 0 });

    limiter.enqueue(embed("a"));
    await vi.advanceTimersByTimeAsync(800);
    // Not sent yet — 800ms < 1000ms window
    expect(sendFn).not.toHaveBeenCalled();

    // New enqueue resets the timer
    limiter.enqueue(embed("b"));
    await vi.advanceTimersByTimeAsync(800);
    // Still not sent — timer was reset
    expect(sendFn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    // Now sent — 1100ms since last enqueue
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([embed("a"), embed("b")]);
  });

  it("swallows sendFn errors silently", async () => {
    sendFn.mockRejectedValueOnce(new Error("network down"));
    limiter = new RateLimiter(sendFn, { batchWindow: 100, minInterval: 0 });

    limiter.enqueue(embed("test"));
    await vi.advanceTimersByTimeAsync(200);

    // Didn't throw — error was caught internally
    expect(sendFn).toHaveBeenCalledTimes(1);
  });
});
