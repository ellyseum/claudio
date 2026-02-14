import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { VapiClient } from "./vapi.js";

describe("VapiClient", () => {
  const config = { apiKey: "pk-test123", assistantId: "asst-abc456" };

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends POST to Vapi phone call API", async () => {
    const client = new VapiClient(config);
    await client.call("+15551234567", "Build failed");

    expect(fetch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(fetch).mock.calls[0];
    expect(call[0]).toBe("https://api.vapi.ai/call/phone");
    expect(call[1]?.method).toBe("POST");
  });

  it("sends correct request body with assistantId and phone", async () => {
    const client = new VapiClient(config);
    await client.call("+15551234567", "Test context");

    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]?.body as string);
    expect(body.assistantId).toBe("asst-abc456");
    expect(body.customer.number).toBe("+15551234567");
    expect(body.assistantOverrides.firstMessage).toBe("Test context");
  });

  it("uses Bearer auth with API key", async () => {
    const client = new VapiClient(config);
    await client.call("+15551234567", "Test");

    const call = vi.mocked(fetch).mock.calls[0];
    const headers = call[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer pk-test123");
  });

  it("returns true on success", async () => {
    const client = new VapiClient(config);
    const result = await client.call("+15551234567", "Test");
    expect(result).toBe(true);
  });

  it("returns false on API error", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({ ok: false, status: 401 } as Response);
    const client = new VapiClient(config);
    const result = await client.call("+15551234567", "Test");
    expect(result).toBe(false);
  });

  it("returns false on network error (never throws)", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network error"));
    const client = new VapiClient(config);
    const result = await client.call("+15551234567", "Test");
    expect(result).toBe(false);
  });

  it("truncates context to 4096 chars", async () => {
    const client = new VapiClient(config);
    const longContext = "x".repeat(5000);
    await client.call("+15551234567", longContext);

    const call = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse(call[1]?.body as string);
    expect(body.assistantOverrides.firstMessage.length).toBe(4096);
  });
});
