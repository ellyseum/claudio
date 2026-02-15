import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TwilioClient, generateStreamTwiml } from "./twilio-client.js";

describe("TwilioClient", () => {
  const secrets = {
    accountSid: "ACtest123",
    authToken: "tok456",
    phoneNumber: "+15559999999",
    defaultTo: "+15551234567",
  };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ sid: "CA_test_sid" }),
      text: () => Promise.resolve(""),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("makeCall", () => {
    it("sends POST to Twilio Calls API", async () => {
      const client = new TwilioClient(secrets);
      await client.makeCall("+15551234567", "https://example.ngrok.io");

      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = vi.mocked(fetch).mock.calls[0];
      expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest123/Calls.json");
      expect(opts?.method).toBe("POST");
    });

    it("includes Basic auth header", async () => {
      const client = new TwilioClient(secrets);
      await client.makeCall("+15551234567", "https://example.ngrok.io");

      const [, opts] = vi.mocked(fetch).mock.calls[0];
      const authHeader = (opts?.headers as Record<string, string>)?.Authorization;
      expect(authHeader).toMatch(/^Basic /);
      const decoded = Buffer.from(authHeader!.slice(6), "base64").toString();
      expect(decoded).toBe("ACtest123:tok456");
    });

    it("includes To, From, Twiml, and StatusCallback params", async () => {
      const client = new TwilioClient(secrets);
      await client.makeCall("+15551234567", "https://example.ngrok.io");

      const [, opts] = vi.mocked(fetch).mock.calls[0];
      const params = new URLSearchParams(opts?.body as string);
      expect(params.get("To")).toBe("+15551234567");
      expect(params.get("From")).toBe("+15559999999");
      expect(params.get("Twiml")).toContain("<Response>");
      expect(params.get("StatusCallback")).toBe("https://example.ngrok.io/api/voice/status");
    });

    it("returns the Call SID", async () => {
      const client = new TwilioClient(secrets);
      const sid = await client.makeCall("+15551234567", "https://example.ngrok.io");
      expect(sid).toBe("CA_test_sid");
    });

    it("throws on non-ok response", async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: false,
        status: 400,
        text: () => Promise.resolve("Bad request"),
      } as Response);

      const client = new TwilioClient(secrets);
      await expect(client.makeCall("+15551234567", "https://example.ngrok.io")).rejects.toThrow("Twilio API error 400");
    });

    it("throws if response missing SID", async () => {
      vi.mocked(fetch).mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({}),
      } as Response);

      const client = new TwilioClient(secrets);
      await expect(client.makeCall("+15551234567", "https://example.ngrok.io")).rejects.toThrow("missing call SID");
    });
  });

  describe("hangup", () => {
    it("sends POST to update call status to completed", async () => {
      const client = new TwilioClient(secrets);
      await client.hangup("CA_test_sid");

      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = vi.mocked(fetch).mock.calls[0];
      expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest123/Calls/CA_test_sid.json");
      expect(opts?.method).toBe("POST");

      const params = new URLSearchParams(opts?.body as string);
      expect(params.get("Status")).toBe("completed");
    });

    it("does not throw on error (logs to stderr)", async () => {
      vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 404 } as Response);
      const client = new TwilioClient(secrets);
      await expect(client.hangup("CA_test_sid")).resolves.toBeUndefined();
    });
  });
});

describe("generateStreamTwiml", () => {
  it("generates valid TwiML with Stream element", () => {
    const twiml = generateStreamTwiml("https://abc123.ngrok.io");
    expect(twiml).toContain('<?xml version="1.0"');
    expect(twiml).toContain("<Response>");
    expect(twiml).toContain("<Say");
    expect(twiml).toContain("<Connect>");
    expect(twiml).toContain("<Stream");
    expect(twiml).toContain("wss://abc123.ngrok.io/ws/media-stream");
    expect(twiml).toContain("</Response>");
  });

  it("converts http to wss protocol", () => {
    const twiml = generateStreamTwiml("http://localhost:3100");
    expect(twiml).toContain("wss://localhost:3100/ws/media-stream");
  });

  it("converts https to wss protocol", () => {
    const twiml = generateStreamTwiml("https://secure.example.com");
    expect(twiml).toContain("wss://secure.example.com/ws/media-stream");
  });

  it("XML-escapes the URL", () => {
    const twiml = generateStreamTwiml("https://test.ngrok.io?foo=1&bar=2");
    expect(twiml).toContain("&amp;");
    expect(twiml).not.toContain("?foo=1&bar=2\""); // Should be escaped
  });
});
