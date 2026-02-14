/**
 * Discord webhook client — outbound only, zero deps (native fetch).
 *
 * Fire-and-forget: logs errors to stderr, never throws.
 * Validates URL on construction to prevent SSRF.
 */

import type { DiscordEmbed } from "./rate-limiter.js";

const WEBHOOK_URL_RE = /^https:\/\/discord\.com\/api\/webhooks\/\d+\/.+$/;

export class WebhookClient {
  private url: string;

  constructor(url: string) {
    if (!WEBHOOK_URL_RE.test(url)) {
      throw new Error("Invalid Discord webhook URL — must match https://discord.com/api/webhooks/<id>/<token>");
    }
    this.url = url;
  }

  /** Send embeds to the webhook. Fire-and-forget — never throws. */
  async send(embeds: DiscordEmbed[]): Promise<void> {
    if (embeds.length === 0) return;

    try {
      const resp = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ embeds }),
      });

      if (!resp.ok) {
        // Log status but not the URL (contains token)
        console.error(`[discord] webhook error: ${resp.status}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      console.error(`[discord] webhook send failed: ${msg}`);
    }
  }
}
