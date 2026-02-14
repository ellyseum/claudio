import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { loadSecrets } from "./secrets.js";

// Mock fs.readFileSync
vi.mock("node:fs", () => ({
  readFileSync: vi.fn(),
}));

import { readFileSync } from "node:fs";

describe("loadSecrets", () => {
  beforeEach(() => {
    vi.mocked(readFileSync).mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads all secrets from env files", () => {
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      const p = String(path);
      if (p.endsWith("ntfy.env")) return "NTFY_TOPIC=my-topic\nNTFY_URL=https://ntfy.example.com";
      if (p.endsWith("twilio.env")) return "TWILIO_SID=AC123\nTWILIO_TOKEN=tok456\nTWILIO_FROM=+15551234567";
      if (p.endsWith("vapi.env")) return "VAPI_API_KEY=pk-abc\nVAPI_ASSISTANT_ID=asst-xyz";
      if (p.endsWith("notifications.env")) return "NOTIFY_PHONE=+15559876543";
      throw new Error("ENOENT");
    });

    const secrets = loadSecrets();
    expect(secrets.ntfyTopic).toBe("my-topic");
    expect(secrets.ntfyUrl).toBe("https://ntfy.example.com");
    expect(secrets.twilioSid).toBe("AC123");
    expect(secrets.twilioToken).toBe("tok456");
    expect(secrets.twilioFrom).toBe("+15551234567");
    expect(secrets.vapiApiKey).toBe("pk-abc");
    expect(secrets.vapiAssistantId).toBe("asst-xyz");
    expect(secrets.phone).toBe("+15559876543");
  });

  it("returns empty config when files are missing", () => {
    vi.mocked(readFileSync).mockImplementation(() => { throw new Error("ENOENT"); });

    const secrets = loadSecrets();
    expect(secrets.ntfyTopic).toBeUndefined();
    expect(secrets.twilioSid).toBeUndefined();
    expect(secrets.vapiApiKey).toBeUndefined();
    expect(secrets.phone).toBeUndefined();
  });

  it("handles partial config (only ntfy)", () => {
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      const p = String(path);
      if (p.endsWith("ntfy.env")) return "NTFY_TOPIC=test-topic";
      throw new Error("ENOENT");
    });

    const secrets = loadSecrets();
    expect(secrets.ntfyTopic).toBe("test-topic");
    expect(secrets.ntfyUrl).toBeUndefined();
    expect(secrets.twilioSid).toBeUndefined();
  });

  it("skips comments and blank lines", () => {
    vi.mocked(readFileSync).mockImplementation((path: unknown) => {
      const p = String(path);
      if (p.endsWith("ntfy.env")) return "# This is a comment\n\n  \nNTFY_TOPIC=real-topic\n# another comment";
      throw new Error("ENOENT");
    });

    const secrets = loadSecrets();
    expect(secrets.ntfyTopic).toBe("real-topic");
  });
});
