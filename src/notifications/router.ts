/**
 * Notification escalation router — dispatches to channels based on level.
 *
 * Escalation ladder:
 *   Level 1 (info)     → ntfy push only
 *   Level 2 (done)     → ntfy push
 *   Level 3 (blocked)  → ntfy + SMS
 *   Level 4 (error)    → SMS
 *   Level 5 (critical) → Phone call (Vapi → Twilio TTS fallback)
 *
 * Channels that are not configured are silently skipped.
 */

import type { NtfyClient } from "./ntfy.js";
import type { TwilioSmsClient } from "./twilio-sms.js";
import type { TwilioVoiceClient } from "./twilio-voice.js";
import type { VapiClient } from "./vapi.js";
import { NotifyRateLimiter, type NotifyPayload } from "./rate-limiter.js";

export interface RouterConfig {
  ntfy?: NtfyClient;
  sms?: TwilioSmsClient;
  voice?: TwilioVoiceClient;
  vapi?: VapiClient;
  phone?: string;
  /** Minimum level to send notifications (default 1) */
  minLevel?: number;
}

/** ntfy priority mapping from escalation level */
function levelToNtfyPriority(level: number): number {
  switch (level) {
    case 1: return 2;  // low
    case 2: return 3;  // default
    case 3: return 4;  // high
    case 4: return 4;  // high
    case 5: return 5;  // urgent
    default: return 3;
  }
}

export class NotifyRouter {
  private config: RouterConfig;
  private limiter: NotifyRateLimiter;

  constructor(config: RouterConfig) {
    this.config = config;
    this.limiter = new NotifyRateLimiter();

    // Register channels with appropriate rate limits
    if (config.ntfy) {
      const ntfy = config.ntfy;
      this.limiter.register("ntfy", async (payloads) => {
        // Batch into single notification
        if (payloads.length === 1) {
          await ntfy.send(payloads[0].title, payloads[0].message, payloads[0].priority);
        } else {
          const title = `${payloads.length} events`;
          const message = payloads.map(p => `${p.title}: ${p.message}`).join("\n").slice(0, 4096);
          await ntfy.send(title, message, Math.max(...payloads.map(p => p.priority ?? 3)));
        }
      }, { minInterval: 2000, batchWindow: 3000, maxBatch: 10 });
    }

    if (config.sms && config.phone) {
      const sms = config.sms;
      const phone = config.phone;
      this.limiter.register("sms", async (payloads) => {
        const text = payloads.map(p => `${p.title}: ${p.message}`).join("\n").slice(0, 1600);
        await sms.send(phone, text);
      }, { minInterval: 30000, batchWindow: 5000, maxBatch: 3 });
    }
  }

  /** Route a notification through the escalation ladder. */
  async route(level: number, title: string, message: string): Promise<void> {
    const minLevel = this.config.minLevel ?? 1;
    if (level < minLevel) return;

    const payload: NotifyPayload = {
      title,
      message,
      priority: levelToNtfyPriority(level),
    };

    // Level 1-2: ntfy push only
    if (level <= 2) {
      this.limiter.enqueue("ntfy", payload);
      return;
    }

    // Level 3: ntfy + SMS
    if (level === 3) {
      this.limiter.enqueue("ntfy", payload);
      this.limiter.enqueue("sms", payload);
      return;
    }

    // Level 4: SMS only
    if (level === 4) {
      this.limiter.enqueue("sms", payload);
      return;
    }

    // Level 5: Phone call (Vapi → Twilio TTS fallback)
    if (level >= 5) {
      await this.escalateToCall(message);
    }
  }

  /** Attempt Vapi AI call, fall back to Twilio TTS. */
  private async escalateToCall(message: string): Promise<void> {
    const phone = this.config.phone;
    if (!phone) {
      console.error("[notify] no phone number configured for voice calls");
      // Fall back to SMS
      this.limiter.enqueue("sms", { title: "CRITICAL", message, priority: 5 });
      return;
    }

    // Try Vapi first
    if (this.config.vapi) {
      const ok = await this.config.vapi.call(phone, message);
      if (ok) return;
      console.error("[notify] vapi failed, falling back to Twilio TTS");
    }

    // Fall back to Twilio TTS
    if (this.config.voice) {
      await this.config.voice.call(phone, message);
      return;
    }

    // Last resort: SMS
    this.limiter.enqueue("sms", { title: "CRITICAL", message, priority: 5 });
  }

  /** Flush all pending notifications (called on destroy). */
  async flush(): Promise<void> {
    await this.limiter.flush();
  }
}
