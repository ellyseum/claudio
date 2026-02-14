import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TwilioVoiceClient } from "./twilio-voice.js";

describe("TwilioVoiceClient", () => {
  const config = { sid: "ACtest123", token: "tok456", from: "+15559999999" };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends POST to Twilio Calls API", async () => {
    const client = new TwilioVoiceClient(config);
    await client.call("+15551234567", "Hello from Claudio");

    expect(fetch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe("https://api.twilio.com/2010-04/Accounts/ACtest123/Calls.json");
    expect(call[1]?.method).toBe("POST");
  });

  it("generates valid TwiML with XML-escaped message", async () => {
    const client = new TwilioVoiceClient(config);
    await client.call("+15551234567", 'Error in "main" — file <test.ts> & more');

    const call = vi.mocked(fetch).mock.calls[0];
    const body = call[1]?.body as string;
    const params = new URLSearchParams(body);
    const twiml = params.get("Twiml")!;

    expect(twiml).toContain("<Response>");
    expect(twiml).toContain("</Say></Response>");
    expect(twiml).toContain("&amp;");
    expect(twiml).toContain("&lt;test.ts&gt;");
    expect(twiml).toContain("&quot;main&quot;");
    expect(twiml).not.toContain("<test.ts>");
  });

  it("uses Polly.Amy voice by default", async () => {
    const client = new TwilioVoiceClient(config);
    await client.call("+15551234567", "Test");

    const call = vi.mocked(fetch).mock.calls[0];
    const body = call[1]?.body as string;
    const params = new URLSearchParams(body);
    expect(params.get("Twiml")).toContain('voice="Polly.Amy"');
  });

  it("accepts custom voice parameter", async () => {
    const client = new TwilioVoiceClient(config);
    await client.call("+15551234567", "Test", "Polly.Joanna");

    const call = vi.mocked(fetch).mock.calls[0];
    const body = call[1]?.body as string;
    const params = new URLSearchParams(body);
    expect(params.get("Twiml")).toContain('voice="Polly.Joanna"');
  });

  it("does not throw on fetch error (fire-and-forget)", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network error"));
    const client = new TwilioVoiceClient(config);
    await expect(client.call("+15551234567", "Test")).resolves.toBeUndefined();
  });

  it("does not throw on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 403 } as Response);
    const client = new TwilioVoiceClient(config);
    await expect(client.call("+15551234567", "Test")).resolves.toBeUndefined();
  });
});
