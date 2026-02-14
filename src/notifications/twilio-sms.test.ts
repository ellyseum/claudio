import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TwilioSmsClient, isE164 } from "./twilio-sms.js";

describe("isE164", () => {
  it("accepts valid E.164 numbers", () => {
    expect(isE164("+15551234567")).toBe(true);
    expect(isE164("+442071234567")).toBe(true);
    expect(isE164("+81312345678")).toBe(true);
  });

  it("rejects invalid formats", () => {
    expect(isE164("5551234567")).toBe(false);
    expect(isE164("+0123")).toBe(false);
    expect(isE164("")).toBe(false);
    expect(isE164("not-a-number")).toBe(false);
  });
});

describe("TwilioSmsClient", () => {
  const config = { sid: "ACtest123", token: "tok456", from: "+15559999999" };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends POST to Twilio Messages API", async () => {
    const client = new TwilioSmsClient(config);
    await client.send("+15551234567", "Hello");

    expect(fetch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe("https://api.twilio.com/2010-04/Accounts/ACtest123/Messages.json");
    expect(call[1]?.method).toBe("POST");
  });

  it("uses Basic auth with base64-encoded SID:Token", async () => {
    const client = new TwilioSmsClient(config);
    await client.send("+15551234567", "Hello");

    const call = vi.mocked(fetch).mock.calls[0];
    const headers = call[1]?.headers as Record<string, string>;
    const expected = Buffer.from("ACtest123:tok456").toString("base64");
    expect(headers.Authorization).toBe(`Basic ${expected}`);
  });

  it("sends form-encoded body with To, From, Body", async () => {
    const client = new TwilioSmsClient(config);
    await client.send("+15551234567", "Test message");

    const call = vi.mocked(fetch).mock.calls[0];
    const body = call[1]?.body as string;
    const params = new URLSearchParams(body);
    expect(params.get("To")).toBe("+15551234567");
    expect(params.get("From")).toBe("+15559999999");
    expect(params.get("Body")).toBe("Test message");
  });

  it("truncates long messages to 1600 chars", async () => {
    const client = new TwilioSmsClient(config);
    const longMsg = "x".repeat(2000);
    await client.send("+15551234567", longMsg);

    const call = vi.mocked(fetch).mock.calls[0];
    const body = call[1]?.body as string;
    const params = new URLSearchParams(body);
    expect(params.get("Body")!.length).toBeLessThanOrEqual(1600);
  });

  it("rejects invalid phone number without calling API", async () => {
    const client = new TwilioSmsClient(config);
    await client.send("not-a-number", "Hello");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not throw on fetch error (fire-and-forget)", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network error"));
    const client = new TwilioSmsClient(config);
    await expect(client.send("+15551234567", "Hello")).resolves.toBeUndefined();
  });

  it("does not throw on non-ok response", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 400 } as Response);
    const client = new TwilioSmsClient(config);
    await expect(client.send("+15551234567", "Hello")).resolves.toBeUndefined();
  });

  it("uses form-urlencoded content type", async () => {
    const client = new TwilioSmsClient(config);
    await client.send("+15551234567", "Hello");

    const call = vi.mocked(fetch).mock.calls[0];
    const headers = call[1]?.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
  });
});
