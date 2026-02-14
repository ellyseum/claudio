import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ChannelLimiter, NotifyRateLimiter, type NotifyPayload, type ChannelSendFn } from "./rate-limiter.js";

describe("ChannelLimiter", () => {
  let sendFn: ReturnType<typeof vi.fn<ChannelSendFn>>;

  beforeEach(() => {
    vi.useFakeTimers();
    sendFn = vi.fn<ChannelSendFn>().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function payload(title: string): NotifyPayload {
    return { title, message: "test" };
  }

  it("batches payloads within the batch window", async () => {
    const limiter = new ChannelLimiter(sendFn, { batchWindow: 3000, minInterval: 0 });

    limiter.enqueue(payload("a"));
    limiter.enqueue(payload("b"));
    expect(sendFn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(3100);
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([payload("a"), payload("b")]);
  });

  it("flushes immediately at max batch size", async () => {
    const limiter = new ChannelLimiter(sendFn, { maxBatch: 2, minInterval: 0, batchWindow: 10000 });

    limiter.enqueue(payload("a"));
    limiter.enqueue(payload("b")); // hits max
    await vi.advanceTimersByTimeAsync(10);

    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it("enforces minimum interval between sends", async () => {
    const limiter = new ChannelLimiter(sendFn, { minInterval: 5000, batchWindow: 100 });

    limiter.enqueue(payload("first"));
    await vi.advanceTimersByTimeAsync(200);
    expect(sendFn).toHaveBeenCalledTimes(1);

    limiter.enqueue(payload("second"));
    await vi.advanceTimersByTimeAsync(200);
    expect(sendFn).toHaveBeenCalledTimes(1); // still throttled

    await vi.advanceTimersByTimeAsync(5000);
    expect(sendFn).toHaveBeenCalledTimes(2);
  });

  it("flush() sends immediately", async () => {
    const limiter = new ChannelLimiter(sendFn, { batchWindow: 99999, minInterval: 0 });
    limiter.enqueue(payload("urgent"));
    expect(sendFn).not.toHaveBeenCalled();

    await limiter.flush();
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it("flush() is a no-op when queue is empty", async () => {
    const limiter = new ChannelLimiter(sendFn);
    await limiter.flush();
    expect(sendFn).not.toHaveBeenCalled();
  });

  it("swallows sendFn errors silently", async () => {
    sendFn.mockRejectedValueOnce(new Error("oops"));
    const limiter = new ChannelLimiter(sendFn, { batchWindow: 100, minInterval: 0 });
    limiter.enqueue(payload("test"));
    await vi.advanceTimersByTimeAsync(200);
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it("resets batch timer on new enqueue", async () => {
    const limiter = new ChannelLimiter(sendFn, { batchWindow: 1000, minInterval: 0 });

    limiter.enqueue(payload("a"));
    await vi.advanceTimersByTimeAsync(800);
    expect(sendFn).not.toHaveBeenCalled();

    limiter.enqueue(payload("b")); // resets timer
    await vi.advanceTimersByTimeAsync(800);
    expect(sendFn).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(300);
    expect(sendFn).toHaveBeenCalledTimes(1);
    expect(sendFn).toHaveBeenCalledWith([payload("a"), payload("b")]);
  });
});

describe("NotifyRateLimiter", () => {
  let sendNtfy: ReturnType<typeof vi.fn<ChannelSendFn>>;
  let sendSms: ReturnType<typeof vi.fn<ChannelSendFn>>;

  beforeEach(() => {
    vi.useFakeTimers();
    sendNtfy = vi.fn<ChannelSendFn>().mockResolvedValue(undefined);
    sendSms = vi.fn<ChannelSendFn>().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("routes to the correct channel", async () => {
    const limiter = new NotifyRateLimiter();
    limiter.register("ntfy", sendNtfy, { batchWindow: 100, minInterval: 0 });
    limiter.register("sms", sendSms, { batchWindow: 100, minInterval: 0 });

    limiter.enqueue("ntfy", { title: "Push", message: "test" });
    limiter.enqueue("sms", { title: "Text", message: "test" });

    await vi.advanceTimersByTimeAsync(200);

    expect(sendNtfy).toHaveBeenCalledTimes(1);
    expect(sendSms).toHaveBeenCalledTimes(1);
    expect(sendNtfy.mock.calls[0][0][0].title).toBe("Push");
    expect(sendSms.mock.calls[0][0][0].title).toBe("Text");
  });

  it("ignores unknown channels", () => {
    const limiter = new NotifyRateLimiter();
    // Should not throw
    limiter.enqueue("nonexistent", { title: "Test", message: "test" });
  });

  it("flush() flushes all channels", async () => {
    const limiter = new NotifyRateLimiter();
    limiter.register("ntfy", sendNtfy, { batchWindow: 99999, minInterval: 0 });
    limiter.register("sms", sendSms, { batchWindow: 99999, minInterval: 0 });

    limiter.enqueue("ntfy", { title: "A", message: "test" });
    limiter.enqueue("sms", { title: "B", message: "test" });

    await limiter.flush();
    expect(sendNtfy).toHaveBeenCalledTimes(1);
    expect(sendSms).toHaveBeenCalledTimes(1);
  });
});
