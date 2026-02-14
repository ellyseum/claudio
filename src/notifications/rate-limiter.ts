/**
 * Per-channel notification rate limiter.
 *
 * Each channel (ntfy, sms, voice) has its own queue with configurable
 * batch window and min interval. Rapid events are batched into a single
 * notification. Based on Discord plugin's rate-limiter pattern.
 */

export interface NotifyPayload {
  title: string;
  message: string;
  /** ntfy priority: 1=min, 3=default, 5=urgent */
  priority?: number;
}

export type ChannelSendFn = (payloads: NotifyPayload[]) => Promise<void>;

export interface ChannelLimiterOpts {
  /** Minimum ms between sends (default 2000) */
  minInterval?: number;
  /** Batch inactivity window ms (default 3000) */
  batchWindow?: number;
  /** Max payloads per batch (default 5) */
  maxBatch?: number;
}

export class ChannelLimiter {
  private queue: NotifyPayload[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSend = 0;
  private sendFn: ChannelSendFn;
  private readonly minInterval: number;
  private readonly batchWindow: number;
  private readonly maxBatch: number;

  constructor(sendFn: ChannelSendFn, opts?: ChannelLimiterOpts) {
    this.sendFn = sendFn;
    this.minInterval = opts?.minInterval ?? 2000;
    this.batchWindow = opts?.batchWindow ?? 3000;
    this.maxBatch = opts?.maxBatch ?? 5;
  }

  enqueue(payload: NotifyPayload): void {
    this.queue.push(payload);

    if (this.queue.length >= this.maxBatch) {
      this.scheduleFlush(0);
      return;
    }

    this.scheduleFlush(this.batchWindow);
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.doFlush();
  }

  private scheduleFlush(delay: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.doFlush();
    }, delay);
  }

  private async doFlush(): Promise<void> {
    if (this.queue.length === 0) return;

    const now = Date.now();
    const elapsed = now - this.lastSend;
    if (elapsed < this.minInterval) {
      this.scheduleFlush(this.minInterval - elapsed);
      return;
    }

    const batch = this.queue.splice(0, this.maxBatch);
    this.lastSend = Date.now();

    try {
      await this.sendFn(batch);
    } catch {
      // Fire-and-forget — errors logged by sendFn
    }

    if (this.queue.length > 0) {
      this.scheduleFlush(this.minInterval);
    }
  }
}

/**
 * Multi-channel rate limiter — manages per-channel ChannelLimiter instances.
 */
export class NotifyRateLimiter {
  private channels = new Map<string, ChannelLimiter>();

  register(name: string, sendFn: ChannelSendFn, opts?: ChannelLimiterOpts): void {
    this.channels.set(name, new ChannelLimiter(sendFn, opts));
  }

  enqueue(channel: string, payload: NotifyPayload): void {
    const limiter = this.channels.get(channel);
    if (limiter) limiter.enqueue(payload);
  }

  async flush(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const limiter of this.channels.values()) {
      promises.push(limiter.flush());
    }
    await Promise.all(promises);
  }
}
