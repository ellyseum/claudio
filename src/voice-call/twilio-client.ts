/**
 * Twilio REST client — native fetch, no SDK.
 *
 * Two operations: makeCall (with Media Streams TwiML) and hangup.
 * TwiML generation included.
 */

import type { TwilioSecrets } from "./secrets.js";

export class TwilioClient {
  private secrets: TwilioSecrets;

  constructor(secrets: TwilioSecrets) {
    this.secrets = secrets;
  }

  /**
   * Place an outbound call with Media Streams.
   * Returns the Call SID on success.
   */
  async makeCall(to: string, tunnelUrl: string): Promise<string> {
    const twiml = generateStreamTwiml(tunnelUrl);
    const auth = Buffer.from(`${this.secrets.accountSid}:${this.secrets.authToken}`).toString("base64");

    const params = new URLSearchParams({
      To: to,
      From: this.secrets.phoneNumber,
      Twiml: twiml,
      StatusCallback: `${tunnelUrl}/api/voice/status`,
      StatusCallbackMethod: "POST",
      StatusCallbackEvent: "initiated ringing answered completed",
    });

    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.secrets.accountSid)}/Calls.json`,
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
      const body = await resp.text();
      throw new Error(`Twilio API error ${resp.status}: ${body.slice(0, 200)}`);
    }

    const data = (await resp.json()) as { sid?: string };
    if (!data.sid) throw new Error("Twilio response missing call SID");
    return data.sid;
  }

  /** Hang up an active call */
  async hangup(callSid: string): Promise<void> {
    const auth = Buffer.from(`${this.secrets.accountSid}:${this.secrets.authToken}`).toString("base64");

    const params = new URLSearchParams({
      Status: "completed",
    });

    const resp = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.secrets.accountSid)}/Calls/${encodeURIComponent(callSid)}.json`,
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
      console.error(`[voice] hangup failed: ${resp.status}`);
    }
  }
}

/**
 * Generate TwiML that connects the call to a Media Stream.
 * The stream URL points at our ngrok tunnel + /ws/media-stream.
 */
export function generateStreamTwiml(tunnelUrl: string): string {
  // Convert https:// to wss:// for WebSocket
  const wsUrl = tunnelUrl.replace(/^https?:\/\//, "wss://") + "/ws/media-stream";
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    '  <Say voice="Polly.Amy">Connecting you to Claude. One moment.</Say>',
    "  <Connect>",
    `    <Stream url="${xmlEscape(wsUrl)}" />`,
    "  </Connect>",
    "</Response>",
  ].join("\n");
}

/** XML-escape for safe TwiML embedding */
function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
