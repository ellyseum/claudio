/**
 * Twilio Voice TTS client — zero deps (native fetch, inline TwiML).
 *
 * Uses Twilio's `Twiml` parameter for inline TwiML — no webhook needed.
 * Fire-and-forget: logs errors to stderr, never throws.
 */

export interface TwilioVoiceConfig {
  sid: string;
  token: string;
  from: string;
}

/** XML-escape text for safe TwiML embedding */
function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export class TwilioVoiceClient {
  private config: TwilioVoiceConfig;

  constructor(config: TwilioVoiceConfig) {
    this.config = config;
  }

  /** Place a one-way TTS call. Fire-and-forget — never throws. */
  async call(to: string, message: string, voice = "Polly.Amy"): Promise<void> {
    // Build inline TwiML
    const escaped = xmlEscape(message.slice(0, 4096));
    const twiml = `<Response><Say voice="${voice}">${escaped}</Say></Response>`;

    try {
      const auth = Buffer.from(`${this.config.sid}:${this.config.token}`).toString("base64");
      const params = new URLSearchParams({
        To: to,
        From: this.config.from,
        Twiml: twiml,
      });

      const resp = await fetch(
        `https://api.twilio.com/2010-04/Accounts/${this.config.sid}/Calls.json`,
        {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: params.toString(),
        },
      );

      if (!resp.ok) {
        console.error(`[notify] voice error: ${resp.status}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      console.error(`[notify] voice call failed: ${msg}`);
    }
  }
}
