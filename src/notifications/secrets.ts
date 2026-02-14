/**
 * Notification secrets loader — reads from ~/.secrets/*.env files.
 *
 * Pattern: identical to Discord plugin's manual file parsing
 * (readFileSync, split lines, switch on key). Never throws.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export interface NotifySecrets {
  // ntfy
  ntfyTopic?: string;
  ntfyUrl?: string;

  // Twilio
  twilioSid?: string;
  twilioToken?: string;
  twilioFrom?: string;

  // Vapi
  vapiApiKey?: string;
  vapiAssistantId?: string;

  // Shared
  phone?: string;
}

function parseEnvFile(filename: string): Map<string, string> {
  const result = new Map<string, string>();
  const envPath = join(homedir(), ".secrets", filename);

  try {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();
      result.set(key, value);
    }
  } catch {
    // File not found or unreadable — return empty map
  }

  return result;
}

export function loadSecrets(): NotifySecrets {
  const ntfy = parseEnvFile("ntfy.env");
  const twilio = parseEnvFile("twilio.env");
  const vapi = parseEnvFile("vapi.env");
  const notify = parseEnvFile("notifications.env");

  return {
    ntfyTopic: ntfy.get("NTFY_TOPIC"),
    ntfyUrl: ntfy.get("NTFY_URL"),
    twilioSid: twilio.get("TWILIO_SID"),
    twilioToken: twilio.get("TWILIO_TOKEN"),
    twilioFrom: twilio.get("TWILIO_FROM"),
    vapiApiKey: vapi.get("VAPI_API_KEY"),
    vapiAssistantId: vapi.get("VAPI_ASSISTANT_ID"),
    phone: notify.get("NOTIFY_PHONE"),
  };
}
