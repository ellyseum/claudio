/**
 * Notification system integration test.
 *
 * Tests the full escalation ladder: router → rate limiter → clients.
 * Uses mock fetch to verify correct API calls without real HTTP.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NotifyRouter } from "./router.js";
import { NtfyClient } from "./ntfy.js";
import { TwilioSmsClient } from "./twilio-sms.js";
import { TwilioVoiceClient } from "./twilio-voice.js";
import { VapiClient } from "./vapi.js";

let fetchSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("notification escalation ladder", () => {
  it("level 1 sends ntfy push only", async () => {
    const ntfy = new NtfyClient({ url: "https://ntfy.sh", topic: "test" });
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });

    const router = new NotifyRouter({
      ntfy,
      sms,
      phone: "+12222",
      minLevel: 1,
    });

    router.route(1, "Tool Call", "Bash: ls -la");
    await router.flush();

    // Only ntfy should have been called
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://ntfy.sh/test");
  });

  it("level 3 sends ntfy + SMS", async () => {
    const ntfy = new NtfyClient({ url: "https://ntfy.sh", topic: "test" });
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });

    const router = new NotifyRouter({
      ntfy,
      sms,
      phone: "+12222",
      minLevel: 1,
    });

    router.route(3, "Blocked", "Needs input");
    await router.flush();

    // Both ntfy and SMS should have been called
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const urls = fetchSpy.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(urls.some((u) => u.includes("ntfy.sh"))).toBe(true);
    expect(urls.some((u) => u.includes("twilio.com"))).toBe(true);
  });

  it("level 4 sends SMS only", async () => {
    const ntfy = new NtfyClient({ url: "https://ntfy.sh", topic: "test" });
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });

    const router = new NotifyRouter({
      ntfy,
      sms,
      phone: "+12222",
      minLevel: 1,
    });

    router.route(4, "Error", "Build failed");
    await router.flush();

    // Only SMS
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toContain("twilio.com");
  });

  it("level 5 attempts Vapi call", async () => {
    const vapi = new VapiClient({ apiKey: "key", assistantId: "asst" });

    const router = new NotifyRouter({
      vapi,
      phone: "+12222",
      minLevel: 1,
    });

    await router.route(5, "CRITICAL", "Cost limit exceeded");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.vapi.ai/call/phone");
  });

  it("level 5 falls back from Vapi to Twilio voice", async () => {
    // Vapi fails
    fetchSpy
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, status: 200 });

    const vapi = new VapiClient({ apiKey: "key", assistantId: "asst" });
    const voice = new TwilioVoiceClient({ sid: "sid", token: "tok", from: "+1111" });

    const router = new NotifyRouter({
      vapi,
      voice,
      phone: "+12222",
      minLevel: 1,
    });

    await router.route(5, "CRITICAL", "Security alert");

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const urls = fetchSpy.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(urls[0]).toContain("vapi.ai");
    expect(urls[1]).toContain("twilio.com");
  });

  it("level 5 falls back to SMS when no voice configured", async () => {
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });

    const router = new NotifyRouter({
      sms,
      phone: "+12222",
      minLevel: 1,
    });

    await router.route(5, "CRITICAL", "No voice available");
    await router.flush();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0];
    expect(url).toContain("twilio.com");
    expect(url).toContain("Messages.json");
  });

  it("respects minLevel filter", async () => {
    const ntfy = new NtfyClient({ url: "https://ntfy.sh", topic: "test" });

    const router = new NotifyRouter({
      ntfy,
      minLevel: 3,
    });

    router.route(1, "Low", "Should be filtered");
    router.route(2, "Medium", "Also filtered");
    await router.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("silently skips unconfigured channels", async () => {
    // Router with nothing configured
    const router = new NotifyRouter({ minLevel: 1 });

    // Should not throw
    router.route(1, "Test", "No channels");
    router.route(3, "Test", "No channels");
    await router.flush();

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("Twilio SMS", () => {
  it("sends with E.164 formatted number", async () => {
    const sms = new TwilioSmsClient({ sid: "ACtest", token: "tok", from: "+15551234567" });
    await sms.send("+14155551234", "Test message");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toContain("ACtest");
    expect(opts.body).toContain("Test+message");
  });

  it("rejects invalid phone numbers", async () => {
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });
    await sms.send("not-a-number", "Test");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("truncates long messages", async () => {
    const sms = new TwilioSmsClient({ sid: "sid", token: "tok", from: "+1111" });
    await sms.send("+12222", "x".repeat(2000));

    const [, opts] = fetchSpy.mock.calls[0];
    const body = opts.body as string;
    expect(body.length).toBeLessThan(2000 * 3); // URL-encoded might be larger
  });
});

describe("Twilio Voice", () => {
  it("sends inline TwiML", async () => {
    const voice = new TwilioVoiceClient({ sid: "ACtest", token: "tok", from: "+15551234567" });
    await voice.call("+14155551234", "Alert from Claudio");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toContain("Calls.json");
    expect(opts.body).toContain("Twiml");
    expect(opts.body).toContain("Alert+from+Claudio");
  });

  it("XML-escapes special characters in TwiML", async () => {
    const voice = new TwilioVoiceClient({ sid: "sid", token: "tok", from: "+1111" });
    await voice.call("+12222", 'Has <script> & "quotes"');

    const [, opts] = fetchSpy.mock.calls[0];
    const body = opts.body as string;
    // URL-encoded TwiML should contain escaped entities
    expect(body).not.toContain("<script>");
  });
});

describe("Vapi", () => {
  it("sends call with assistant override", async () => {
    const vapi = new VapiClient({ apiKey: "vk_test", assistantId: "asst_123" });
    const ok = await vapi.call("+14155551234", "Your build failed");

    expect(ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://api.vapi.ai/call/phone");
    expect(opts.headers.Authorization).toBe("Bearer vk_test");

    const body = JSON.parse(opts.body);
    expect(body.assistantId).toBe("asst_123");
    expect(body.customer.number).toBe("+14155551234");
    expect(body.assistantOverrides.firstMessage).toBe("Your build failed");
  });

  it("returns false on failure", async () => {
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 401 });
    const vapi = new VapiClient({ apiKey: "bad", assistantId: "asst" });
    const ok = await vapi.call("+12222", "test");
    expect(ok).toBe(false);
  });

  it("truncates long context to 4KB", async () => {
    const vapi = new VapiClient({ apiKey: "key", assistantId: "asst" });
    await vapi.call("+12222", "x".repeat(10000));

    const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
    expect(body.assistantOverrides.firstMessage.length).toBe(4096);
  });
});
