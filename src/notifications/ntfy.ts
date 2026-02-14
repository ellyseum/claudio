/**
 * ntfy.sh push notification client — zero deps (native fetch).
 *
 * Fire-and-forget: logs errors to stderr, never throws.
 * ntfy priority: 1=min, 2=low, 3=default, 4=high, 5=urgent.
 */

export interface NtfyConfig {
  url: string;
  topic: string;
}

export class NtfyClient {
  private config: NtfyConfig;

  constructor(config: NtfyConfig) {
    this.config = config;
  }

  /** Send a push notification. Fire-and-forget — never throws. */
  async send(title: string, message: string, priority = 3): Promise<void> {
    try {
      const resp = await fetch(`${this.config.url}/${this.config.topic}`, {
        method: "POST",
        headers: {
          Title: title,
          Priority: String(Math.min(Math.max(priority, 1), 5)),
          "Content-Type": "text/plain",
        },
        body: message,
      });

      if (!resp.ok) {
        console.error(`[notify] ntfy error: ${resp.status}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      console.error(`[notify] ntfy send failed: ${msg}`);
    }
  }
}
