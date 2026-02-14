/**
 * Discord webhook rate limiter — batches embeds and enforces minimum send interval.
 *
 * Discord allows 10 embeds per message. We batch rapid events (3s inactivity window)
 * and enforce a 2s minimum between sends to stay well within rate limits.
 */

export interface DiscordEmbed {
  title?: string;
  description?: string;
  color?: number;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: { text: string };
  timestamp?: string;
}

export type SendFn = (embeds: DiscordEmbed[]) => Promise<void>;

export class RateLimiter {
  private queue: DiscordEmbed[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSend = 0;
  private sendFn: SendFn;
  private readonly minInterval: number;
  private readonly batchWindow: number;
  private readonly maxBatch: number;

  constructor(
    sendFn: SendFn,
    opts?: { minInterval?: number; batchWindow?: number; maxBatch?: number },
  ) {
    this.sendFn = sendFn;
    this.minInterval = opts?.minInterval ?? 2000;
    this.batchWindow = opts?.batchWindow ?? 3000;
    this.maxBatch = opts?.maxBatch ?? 10;
  }

  /** Enqueue an embed for sending. Batches automatically. */
  enqueue(embed: DiscordEmbed): void {
    this.queue.push(embed);

    // If we've hit max batch size, flush immediately
    if (this.queue.length >= this.maxBatch) {
      this.scheduleFlush(0);
      return;
    }

    // Otherwise reset the inactivity timer
    this.scheduleFlush(this.batchWindow);
  }

  /** Force flush any pending embeds (called on destroy) */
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

    // Enforce minimum interval between sends
    const now = Date.now();
    const elapsed = now - this.lastSend;
    if (elapsed < this.minInterval) {
      this.scheduleFlush(this.minInterval - elapsed);
      return;
    }

    // Take up to maxBatch embeds
    const batch = this.queue.splice(0, this.maxBatch);
    this.lastSend = Date.now();

    try {
      await this.sendFn(batch);
    } catch {
      // Fire-and-forget — errors logged by sendFn, not here
    }

    // If more in queue, schedule next batch
    if (this.queue.length > 0) {
      this.scheduleFlush(this.minInterval);
    }
  }
}
