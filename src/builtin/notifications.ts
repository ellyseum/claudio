/**
 * Notifications plugin — escalation ladder from push to phone calls.
 *
 * Channels:
 *   ntfy.sh       (push)   — free, zero deps, native fetch
 *   Twilio SMS    (text)   — ~$0.008/msg, zero deps
 *   Twilio Voice  (TTS)    — ~$0.014/min, zero deps, inline TwiML
 *   Vapi.ai       (AI)     — ~$0.05-0.10/min, zero deps (raw fetch)
 *
 * Escalation ladder:
 *   Level 1 (info)     → ntfy push only           — tool calls, file writes
 *   Level 2 (done)     → ntfy push                — task complete, session idle
 *   Level 3 (blocked)  → ntfy + SMS               — approval prompt, needs input
 *   Level 4 (error)    → SMS                      — build failed, retries exhausted
 *   Level 5 (critical) → Phone call (Vapi/TTS)    — cost limit, security alert
 *
 * Activated by --notify flag. Secrets from ~/.secrets/{ntfy,twilio,vapi,notifications}.env.
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import { loadSecrets, type NotifySecrets } from "../notifications/secrets.js";
import { NtfyClient } from "../notifications/ntfy.js";
import { TwilioSmsClient } from "../notifications/twilio-sms.js";
import { TwilioVoiceClient } from "../notifications/twilio-voice.js";
import { VapiClient } from "../notifications/vapi.js";
import { NotifyRouter } from "../notifications/router.js";
import {
  formatToolCall,
  formatIdle,
  formatBlocked,
  formatError,
  formatCritical,
  summarizeTool,
} from "../notifications/formatters.js";

// ── Plugin state ────────────────────────────────────────────────────

let ctx: PluginContext | null = null;
let router: NotifyRouter | null = null;
let secrets: NotifySecrets | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let lastActivity = Date.now();

// Track recent file edits for batching
let editBatch: { files: string[]; timer: ReturnType<typeof setTimeout> | null } = {
  files: [],
  timer: null,
};

// Idle detection: 5 minutes of no activity
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

// ── Noisy tools to skip ─────────────────────────────────────────────

const SKIP_TOOLS = new Set(["Read", "Glob", "Grep", "WebSearch", "WebFetch", "TaskList", "TaskGet"]);

// ── Bridge handler helpers ──────────────────────────────────────────

function parseToolInput(input: string | undefined): { tool: string; args: Record<string, unknown> } | null {
  if (!input) return null;
  try {
    const parsed = typeof input === "string" ? JSON.parse(input) : input;
    return {
      tool: parsed.tool_name ?? parsed.tool ?? "unknown",
      args: parsed.tool_input ?? parsed.input ?? {},
    };
  } catch {
    return null;
  }
}

function resetIdleTimer(): void {
  lastActivity = Date.now();
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!router) return;
    const idleSecs = Math.round((Date.now() - lastActivity) / 1000);
    const msg = formatIdle(idleSecs);
    router.route(2, msg.title, msg.message);
  }, IDLE_TIMEOUT_MS);
}

function flushEditBatch(): void {
  if (editBatch.files.length === 0) return;
  const files = [...editBatch.files];
  editBatch.files = [];
  if (editBatch.timer) {
    clearTimeout(editBatch.timer);
    editBatch.timer = null;
  }
  if (router) {
    const msg = formatToolCall("Edit", `${files.length} file(s): ${files.join(", ")}`);
    router.route(1, msg.title, msg.message);
  }
}

// ── Plugin ──────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "notifications",
  description: "Push/SMS/Voice Notifications",

  order: { priority: 10, after: ["session-parser", "audit"] },

  flags: [
    { name: "--notify", type: "boolean", description: "Enable notification escalation ladder", default: false },
    { name: "--notify-level", type: "number", description: "Minimum escalation level (1-5, default 1)" },
    { name: "--notify-sms", type: "boolean", description: "Enable SMS notifications (requires Twilio)", default: false },
    { name: "--notify-voice", type: "boolean", description: "Enable voice calls (requires Twilio/Vapi)", default: false },
  ],

  bridgeHandlers: {
    async PostToolUse(req) {
      if (!router) return { exitCode: 0 };

      resetIdleTimer();

      const info = parseToolInput(req.input);
      if (!info) return { exitCode: 0 };

      const { tool, args } = info;

      // Skip noisy read-only tools
      if (SKIP_TOOLS.has(tool)) return { exitCode: 0 };

      // Batch file edits (Write, Edit)
      if (tool === "Write" || tool === "Edit") {
        const filePath = typeof args.file_path === "string" ? args.file_path : "unknown";
        if (!editBatch.files.includes(filePath)) {
          editBatch.files.push(filePath);
        }
        if (editBatch.timer) clearTimeout(editBatch.timer);
        editBatch.timer = setTimeout(flushEditBatch, 5000);
        return { exitCode: 0 };
      }

      // Everything else gets a Level 1 push
      const summary = summarizeTool(tool, args);
      const msg = formatToolCall(tool, summary);
      router.route(1, msg.title, msg.message);

      return { exitCode: 0 };
    },

    async Notification(req) {
      if (!router) return { exitCode: 0 };

      let message = "notification received";
      let level = 4; // Default: error level
      if (req.input) {
        try {
          const parsed = typeof req.input === "string" ? JSON.parse(req.input) : req.input;
          message = parsed.message ?? parsed.text ?? String(req.input).slice(0, 300);
          if (parsed.type === "info") level = 1;
          else if (parsed.type === "done") level = 2;
          else if (parsed.type === "blocked") level = 3;
          else if (parsed.type === "critical") level = 5;
        } catch {
          message = String(req.input).slice(0, 300);
        }
      }

      const msg = formatError(message);
      router.route(level, msg.title, msg.message);

      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (!pluginCtx.flags["--notify"]) return;

    ctx = pluginCtx;
    secrets = loadSecrets();

    const minLevel = typeof pluginCtx.flags["--notify-level"] === "number"
      ? Math.min(Math.max(Math.round(pluginCtx.flags["--notify-level"] as number), 1), 5)
      : 1;

    const smsEnabled = pluginCtx.flags["--notify-sms"] as boolean;
    const voiceEnabled = pluginCtx.flags["--notify-voice"] as boolean;

    // Build clients from available secrets
    let ntfy: NtfyClient | undefined;
    let sms: TwilioSmsClient | undefined;
    let voice: TwilioVoiceClient | undefined;
    let vapi: VapiClient | undefined;

    // ntfy (always try — it's free)
    if (secrets.ntfyTopic) {
      ntfy = new NtfyClient({
        url: secrets.ntfyUrl || "https://ntfy.sh",
        topic: secrets.ntfyTopic,
      });
      console.error("[notify] ntfy: configured");
    } else {
      console.error("[notify] ntfy: none (set NTFY_TOPIC in ~/.secrets/ntfy.env)");
    }

    // Twilio SMS (gated by --notify-sms)
    if (smsEnabled && secrets.twilioSid && secrets.twilioToken && secrets.twilioFrom) {
      sms = new TwilioSmsClient({
        sid: secrets.twilioSid,
        token: secrets.twilioToken,
        from: secrets.twilioFrom,
      });
      console.error("[notify] sms: configured");
    } else if (smsEnabled) {
      console.error("[notify] sms: missing credentials (set TWILIO_SID/TOKEN/FROM in ~/.secrets/twilio.env)");
    }

    // Twilio Voice (gated by --notify-voice)
    if (voiceEnabled && secrets.twilioSid && secrets.twilioToken && secrets.twilioFrom) {
      voice = new TwilioVoiceClient({
        sid: secrets.twilioSid,
        token: secrets.twilioToken,
        from: secrets.twilioFrom,
      });
      console.error("[notify] voice tts: configured");
    } else if (voiceEnabled) {
      console.error("[notify] voice tts: missing Twilio credentials");
    }

    // Vapi (gated by --notify-voice)
    if (voiceEnabled && secrets.vapiApiKey && secrets.vapiAssistantId) {
      vapi = new VapiClient({
        apiKey: secrets.vapiApiKey,
        assistantId: secrets.vapiAssistantId,
      });
      console.error("[notify] vapi: configured");
    } else if (voiceEnabled) {
      console.error("[notify] vapi: none (set VAPI_API_KEY/ASSISTANT_ID in ~/.secrets/vapi.env)");
    }

    // Phone number
    if (secrets.phone) {
      console.error("[notify] phone: configured");
    } else if (smsEnabled || voiceEnabled) {
      console.error("[notify] phone: none (set NOTIFY_PHONE in ~/.secrets/notifications.env)");
    }

    // Create router
    router = new NotifyRouter({
      ntfy,
      sms,
      voice,
      vapi,
      phone: secrets.phone,
      minLevel,
    });

    // Start idle timer
    resetIdleTimer();

    // Listen for blocking events on bus
    pluginCtx.bus.on("session.blocking", (data?: unknown) => {
      if (!router) return;
      const reason = typeof data === "string" ? data : "needs input";
      const msg = formatBlocked(reason);
      router.route(3, msg.title, msg.message);
    });

    // Listen for critical events on bus
    pluginCtx.bus.on("notify.critical", (data?: unknown) => {
      if (!router) return;
      const reason = typeof data === "object" && data !== null && "message" in data
        ? String((data as Record<string, unknown>).message)
        : typeof data === "string" ? data : "critical event";
      const msg = formatCritical(reason);
      router.route(5, msg.title, msg.message);
    });

    // Listen for notify.send bus events (programmatic API)
    pluginCtx.bus.on("notify.send", (data?: unknown) => {
      if (!router) return;
      if (typeof data !== "object" || data === null) return;
      const d = data as Record<string, unknown>;
      const level = typeof d.level === "number" ? d.level : 2;
      const title = typeof d.title === "string" ? d.title : "Notification";
      const message = typeof d.message === "string" ? d.message : "";
      router.route(level, title, message);
    });

    // Listen for Vapi webhook callbacks (from web-server plugin)
    pluginCtx.bus.on("vapi.callback", async (data?: unknown) => {
      if (!ctx || !data || typeof data !== "object") return;
      const payload = data as Record<string, unknown>;

      // Extract transcript from Vapi callback
      const message = payload.message as Record<string, unknown> | undefined;
      if (!message) return;

      const transcript = typeof message.transcript === "string" ? message.transcript : null;
      if (!transcript) return;

      // Scan inbound text through Carapace (fail-closed)
      let carapaceScan: ((text: string) => { action: string }) | null = null;
      try {
        const carapace = await import("@honeybee-ai/carapace") as { scan: (text: string) => { action: string } };
        carapaceScan = carapace.scan;
      } catch {
        console.error("[notify] carapace not installed — refusing inbound voice transcript (fail closed)");
        return;
      }

      try {
        const result = carapaceScan(transcript);
        if (result.action === "BLOCK") {
          console.error("[notify] carapace blocked inbound voice transcript");
          return;
        }
      } catch {
        console.error("[notify] carapace scan error — refusing inbound (fail closed)");
        return;
      }

      // Strip control characters
      const cleaned = transcript.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
      if (cleaned.trim()) {
        ctx.write(cleaned + "\r");
        console.error(`[notify] injected voice transcript: ${cleaned.slice(0, 100)}`);
      }
    });
  },

  async destroy() {
    // Flush pending edits
    flushEditBatch();

    // Clear idle timer
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    // Flush rate limiters
    if (router) {
      await router.flush();
      router = null;
    }

    ctx = null;
    secrets = null;
    editBatch = { files: [], timer: null };
  },
};

export default plugin;
