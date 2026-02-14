/**
 * Twilio SMS client — zero deps (native fetch, form-encoded).
 *
 * Fire-and-forget: logs errors to stderr, never throws.
 */

export interface TwilioSmsConfig {
  sid: string;
  token: string;
  from: string;
}

/** Validate E.164 phone number format */
export function isE164(phone: string): boolean {
  return /^\+[1-9]\d{1,14}$/.test(phone);
}

export class TwilioSmsClient {
  private config: TwilioSmsConfig;

  constructor(config: TwilioSmsConfig) {
    this.config = config;
  }

  /** Send an SMS. Fire-and-forget — never throws. */
  async send(to: string, body: string): Promise<void> {
    if (!isE164(to)) {
      console.error(`[notify] sms: invalid phone number format (expected E.164)`);
      return;
    }

    // Truncate to SMS limit (1600 chars for Twilio long SMS)
    const truncated = body.length > 1600 ? body.slice(0, 1597) + "..." : body;

    try {
      const auth = Buffer.from(`${this.config.sid}:${this.config.token}`).toString("base64");
      const params = new URLSearchParams({
        To: to,
        From: this.config.from,
        Body: truncated,
      });

      const resp = await fetch(
        `https://api.twilio.com/2010-04/Accounts/${this.config.sid}/Messages.json`,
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
        console.error(`[notify] sms error: ${resp.status}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      console.error(`[notify] sms send failed: ${msg}`);
    }
  }
}
