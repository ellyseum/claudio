/**
 * Voice Call secrets loader — reads Twilio + GCP credentials from ~/.secrets/.
 *
 * Credentials are loaded in-process and never printed.
 * Uses env vars as override: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, etc.
 */

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface TwilioSecrets {
  accountSid: string;
  authToken: string;
  phoneNumber: string;
  defaultTo: string;
}

export interface GcpSecrets {
  /** Path to service account JSON (for GOOGLE_APPLICATION_CREDENTIALS) */
  keyFilePath: string;
}

/** Load Twilio creds from env or ~/.secrets/twilio.env */
export function loadTwilioSecrets(): TwilioSecrets | null {
  // Try env vars first (CLAUDIO_DEFAULT_CALL_NUMBER preferred; legacy JOCELYN_PHONE_NUMBER as fallback)
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_PHONE_NUMBER;
  const to = process.env.CLAUDIO_DEFAULT_CALL_NUMBER || process.env.JOCELYN_PHONE_NUMBER;

  if (sid && token && from && to) {
    return { accountSid: sid, authToken: token, phoneNumber: from, defaultTo: to };
  }

  // Fall back to secrets file
  const envFile = path.join(homedir(), ".secrets", "twilio.env");
  if (!existsSync(envFile)) return null;

  try {
    const content = readFileSync(envFile, "utf-8");
    const vars = parseEnvFile(content);
    const aSid = vars.TWILIO_ACCOUNT_SID;
    const aToken = vars.TWILIO_AUTH_TOKEN;
    const aFrom = vars.TWILIO_PHONE_NUMBER;
    const aTo = vars.CLAUDIO_DEFAULT_CALL_NUMBER || vars.JOCELYN_PHONE_NUMBER;

    if (!aSid || !aToken || !aFrom || !aTo) return null;
    return { accountSid: aSid, authToken: aToken, phoneNumber: aFrom, defaultTo: aTo };
  } catch {
    return null;
  }
}

/** Load GCP service account path from env or ~/.secrets/ */
export function loadGcpSecrets(): GcpSecrets | null {
  // Check GOOGLE_APPLICATION_CREDENTIALS env var
  const envPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (envPath && existsSync(envPath)) {
    return { keyFilePath: envPath };
  }

  // Fall back to well-known location
  const keyFile = path.join(homedir(), ".secrets", "gcp-service-account.json");
  if (!existsSync(keyFile)) return null;
  return { keyFilePath: keyFile };
}

/** Parse a simple KEY=VALUE env file (strips quotes, ignores comments) */
function parseEnvFile(content: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}
