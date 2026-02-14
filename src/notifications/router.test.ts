import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NotifyRouter } from "./router.js";

// Create mock clients
function mockNtfy() {
  return { send: vi.fn().mockResolvedValue(undefined) };
}
function mockSms() {
  return { send: vi.fn().mockResolvedValue(undefined) };
}
function mockVoice() {
  return { call: vi.fn().mockResolvedValue(undefined) };
}
function mockVapi() {
  return { call: vi.fn().mockResolvedValue(true) };
}

describe("NotifyRouter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("routes level 1 to ntfy only", async () => {
    const ntfy = mockNtfy();
    const sms = mockSms();
    const router = new NotifyRouter({ ntfy: ntfy as any, sms: sms as any, phone: "+15551234567" });

    await router.route(1, "Tool", "Read file");
    await vi.advanceTimersByTimeAsync(5000);
    await router.flush();

    expect(ntfy.send).toHaveBeenCalled();
    expect(sms.send).not.toHaveBeenCalled();
  });

  it("routes level 2 to ntfy only", async () => {
    const ntfy = mockNtfy();
    const sms = mockSms();
    const router = new NotifyRouter({ ntfy: ntfy as any, sms: sms as any, phone: "+15551234567" });

    await router.route(2, "Idle", "Session idle");
    await vi.advanceTimersByTimeAsync(5000);
    await router.flush();

    expect(ntfy.send).toHaveBeenCalled();
    expect(sms.send).not.toHaveBeenCalled();
  });

  it("routes level 3 to ntfy + SMS", async () => {
    const ntfy = mockNtfy();
    const sms = mockSms();
    const router = new NotifyRouter({ ntfy: ntfy as any, sms: sms as any, phone: "+15551234567" });

    await router.route(3, "Blocked", "Needs input");
    await vi.advanceTimersByTimeAsync(35000); // past SMS min interval
    await router.flush();

    expect(ntfy.send).toHaveBeenCalled();
    expect(sms.send).toHaveBeenCalled();
  });

  it("routes level 4 to SMS only", async () => {
    const ntfy = mockNtfy();
    const sms = mockSms();
    const router = new NotifyRouter({ ntfy: ntfy as any, sms: sms as any, phone: "+15551234567" });

    await router.route(4, "Error", "Build failed");
    await vi.advanceTimersByTimeAsync(35000);
    await router.flush();

    expect(ntfy.send).not.toHaveBeenCalled();
    expect(sms.send).toHaveBeenCalled();
  });

  it("routes level 5 to Vapi call", async () => {
    const vapi = mockVapi();
    const router = new NotifyRouter({ vapi: vapi as any, phone: "+15551234567" });

    await router.route(5, "CRITICAL", "Security alert");

    expect(vapi.call).toHaveBeenCalledWith("+15551234567", "Security alert");
  });

  it("falls back from Vapi to Twilio voice on failure", async () => {
    const vapi = mockVapi();
    vapi.call.mockResolvedValueOnce(false);
    const voice = mockVoice();
    const router = new NotifyRouter({ vapi: vapi as any, voice: voice as any, phone: "+15551234567" });

    await router.route(5, "CRITICAL", "Alert");

    expect(vapi.call).toHaveBeenCalled();
    expect(voice.call).toHaveBeenCalledWith("+15551234567", "Alert");
  });

  it("respects minLevel threshold", async () => {
    const ntfy = mockNtfy();
    const router = new NotifyRouter({ ntfy: ntfy as any, minLevel: 3 });

    await router.route(1, "Info", "low priority");
    await router.route(2, "Done", "medium priority");
    await vi.advanceTimersByTimeAsync(5000);
    await router.flush();

    expect(ntfy.send).not.toHaveBeenCalled();
  });

  it("sends when level meets minLevel", async () => {
    const ntfy = mockNtfy();
    const router = new NotifyRouter({ ntfy: ntfy as any, minLevel: 3 });

    await router.route(3, "Blocked", "meets threshold");
    await vi.advanceTimersByTimeAsync(5000);
    await router.flush();

    expect(ntfy.send).toHaveBeenCalled();
  });

  it("skips unconfigured channels without error", async () => {
    // No ntfy, no sms, no voice, no vapi — should not throw
    const router = new NotifyRouter({ phone: "+15551234567" });
    await router.route(1, "Info", "nothing configured");
    await router.route(3, "Blocked", "still nothing");
    await router.route(5, "Critical", "no voice either");
    await router.flush();
    // Just verify no exceptions
  });

  it("falls back to SMS when no phone for voice call", async () => {
    const sms = mockSms();
    const router = new NotifyRouter({ sms: sms as any, phone: "+15551234567" });

    await router.route(5, "CRITICAL", "No voice configured");
    await vi.advanceTimersByTimeAsync(35000);
    await router.flush();

    expect(sms.send).toHaveBeenCalled();
  });
});
