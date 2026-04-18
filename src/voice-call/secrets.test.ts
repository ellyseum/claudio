import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { loadTwilioSecrets, loadGcpSecrets } from "./secrets.js";

// Mock fs
vi.mock("node:fs", () => ({
  readFileSync: vi.fn(),
  existsSync: vi.fn(),
}));

import { readFileSync, existsSync } from "node:fs";

describe("loadTwilioSecrets", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(readFileSync).mockReturnValue("");
    // Clear env vars
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    delete process.env.CLAUDIO_DEFAULT_CALL_NUMBER;
    delete process.env.JOCELYN_PHONE_NUMBER;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("returns null when no env vars and no secrets file", () => {
    expect(loadTwilioSecrets()).toBeNull();
  });

  it("loads from env vars when all are set", () => {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "tok123";
    process.env.TWILIO_PHONE_NUMBER = "+15559999999";
    process.env.CLAUDIO_DEFAULT_CALL_NUMBER = "+15551234567";

    const result = loadTwilioSecrets();
    expect(result).toEqual({
      accountSid: "ACtest",
      authToken: "tok123",
      phoneNumber: "+15559999999",
      defaultTo: "+15551234567",
    });
  });

  it("falls back to secrets file when env incomplete", () => {
    process.env.TWILIO_ACCOUNT_SID = "ACpartial";
    // Missing others

    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(
      'TWILIO_ACCOUNT_SID=ACfile\nTWILIO_AUTH_TOKEN=tokfile\nTWILIO_PHONE_NUMBER=+15550001111\nCLAUDIO_DEFAULT_CALL_NUMBER=+15550002222\n',
    );

    const result = loadTwilioSecrets();
    expect(result).toEqual({
      accountSid: "ACfile",
      authToken: "tokfile",
      phoneNumber: "+15550001111",
      defaultTo: "+15550002222",
    });
  });

  it("handles quoted values in env file", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(
      'TWILIO_ACCOUNT_SID="ACquoted"\nTWILIO_AUTH_TOKEN=\'tokquoted\'\nTWILIO_PHONE_NUMBER=+15550001111\nCLAUDIO_DEFAULT_CALL_NUMBER=+15550002222\n',
    );

    const result = loadTwilioSecrets();
    expect(result?.accountSid).toBe("ACquoted");
    expect(result?.authToken).toBe("tokquoted");
  });

  it("skips comments and blank lines", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(
      '# Twilio config\n\nTWILIO_ACCOUNT_SID=ACskip\nTWILIO_AUTH_TOKEN=tokskip\nTWILIO_PHONE_NUMBER=+15550001111\nCLAUDIO_DEFAULT_CALL_NUMBER=+15550002222\n',
    );

    const result = loadTwilioSecrets();
    expect(result?.accountSid).toBe("ACskip");
  });

  it("returns null if secrets file is incomplete", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue("TWILIO_ACCOUNT_SID=AConly\n");

    expect(loadTwilioSecrets()).toBeNull();
  });

  it("accepts legacy JOCELYN_PHONE_NUMBER env var as fallback", () => {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "tok123";
    process.env.TWILIO_PHONE_NUMBER = "+15559999999";
    process.env.JOCELYN_PHONE_NUMBER = "+15551234567";

    const result = loadTwilioSecrets();
    expect(result?.defaultTo).toBe("+15551234567");
  });

  it("CLAUDIO_DEFAULT_CALL_NUMBER takes precedence over legacy JOCELYN_PHONE_NUMBER", () => {
    process.env.TWILIO_ACCOUNT_SID = "ACtest";
    process.env.TWILIO_AUTH_TOKEN = "tok123";
    process.env.TWILIO_PHONE_NUMBER = "+15559999999";
    process.env.CLAUDIO_DEFAULT_CALL_NUMBER = "+15551111111";
    process.env.JOCELYN_PHONE_NUMBER = "+15552222222";

    const result = loadTwilioSecrets();
    expect(result?.defaultTo).toBe("+15551111111");
  });
});

describe("loadGcpSecrets", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    vi.mocked(existsSync).mockReturnValue(false);
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  });

  afterEach(() => {
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("returns null when no env and no file", () => {
    expect(loadGcpSecrets()).toBeNull();
  });

  it("loads from GOOGLE_APPLICATION_CREDENTIALS env var", () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/tmp/gcp-key.json";
    vi.mocked(existsSync).mockReturnValue(true);

    const result = loadGcpSecrets();
    expect(result).toEqual({ keyFilePath: "/tmp/gcp-key.json" });
  });

  it("falls back to ~/.secrets/gcp-service-account.json", () => {
    vi.mocked(existsSync).mockImplementation((p) => {
      return String(p).includes("gcp-service-account.json");
    });

    const result = loadGcpSecrets();
    expect(result).not.toBeNull();
    expect(result!.keyFilePath).toContain("gcp-service-account.json");
  });

  it("returns null if env path does not exist", () => {
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/nonexistent/key.json";
    vi.mocked(existsSync).mockReturnValue(false);

    expect(loadGcpSecrets()).toBeNull();
  });
});
