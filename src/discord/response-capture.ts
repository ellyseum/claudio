/**
 * Response capture — bridges Claude's session.message bus events to Discord replies.
 *
 * When a Discord message triggers a Claude prompt (chat relay or !say),
 * we "start a capture" that waits for the next session.message event
 * and replies to the original Discord message with Claude's response.
 *
 * Only one pending capture at a time — new capture cancels old.
 * 120s timeout fallback replies with "(no response)".
 */

import type { EventBus } from "../event-bus.js";
import type { DiscordEmbed } from "./rate-limiter.js";

export interface ReplyTarget {
  /** Reply function — sends embeds as a reply to the Discord message */
  reply(embeds: DiscordEmbed[]): Promise<void>;
}

export class ResponseCapture {
  private bus: EventBus;
  private pending: { target: ReplyTarget; timer: ReturnType<typeof setTimeout> } | null = null;
  private listener: ((data?: unknown) => void) | null = null;

  constructor(bus: EventBus) {
    this.bus = bus;
  }

  /** Start capturing — next session.message will reply to this target */
  startCapture(target: ReplyTarget): void {
    // Cancel any existing capture
    this.cancelPending();

    // Set up listener for the next session.message
    this.listener = (data?: unknown) => {
      const text = data as string | undefined;
      if (!text) return;

      this.bus.off("session.message", this.listener!);
      this.listener = null;

      const pending = this.pending;
      if (!pending) return;
      this.pending = null;
      clearTimeout(pending.timer);

      // Truncate to Discord limit (2000 chars minus embed overhead)
      const truncated = text.length > 1900 ? text.slice(0, 1897) + "\u2026" : text;

      pending.target.reply([{
        description: truncated,
        color: 0xf1c40f, // gold
        timestamp: new Date().toISOString(),
      }]).catch(() => {
        // Fire-and-forget
      });
    };

    this.bus.on("session.message", this.listener);

    // 120s timeout
    const timer = setTimeout(() => {
      if (this.listener) {
        this.bus.off("session.message", this.listener);
        this.listener = null;
      }
      const pending = this.pending;
      if (!pending) return;
      this.pending = null;

      pending.target.reply([{
        description: "(no response within 120s)",
        color: 0x95a5a6, // gray
        timestamp: new Date().toISOString(),
      }]).catch(() => {});
    }, 120_000);

    this.pending = { target, timer };
  }

  /** Cancel any pending capture */
  cancelPending(): void {
    if (this.listener) {
      this.bus.off("session.message", this.listener);
      this.listener = null;
    }
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending = null;
    }
  }

  destroy(): void {
    this.cancelPending();
  }
}
