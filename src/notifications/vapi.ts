/**
 * Vapi.ai conversational voice client — zero deps (raw fetch).
 *
 * Places an outbound phone call with an AI assistant that can have
 * a two-way conversation. Uses Vapi's simple REST API.
 *
 * Graceful degradation: if Vapi is not configured, returns false
 * so the router can fall back to Twilio TTS.
 */

export interface VapiConfig {
  apiKey: string;
  assistantId: string;
}

export class VapiClient {
  private config: VapiConfig;

  constructor(config: VapiConfig) {
    this.config = config;
  }

  /**
   * Place an AI voice call.
   * Returns true if the call was initiated, false on failure.
   * The `context` string is injected as the assistant's firstMessage
   * so it knows what to report on.
   */
  async call(phone: string, context: string): Promise<boolean> {
    try {
      const resp = await fetch("https://api.vapi.ai/call/phone", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          assistantId: this.config.assistantId,
          customer: { number: phone },
          assistantOverrides: {
            firstMessage: context.slice(0, 4096),
          },
        }),
      });

      if (!resp.ok) {
        console.error(`[notify] vapi error: ${resp.status}`);
        return false;
      }

      return true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      console.error(`[notify] vapi call failed: ${msg}`);
      return false;
    }
  }
}
