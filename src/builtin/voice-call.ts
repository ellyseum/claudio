/**
 * Voice Call plugin — live bidirectional phone calls via Twilio Media Streams.
 *
 * Architecture:
 *   Phone ↔ Twilio ↔ ngrok ↔ Claudio web server
 *     ↓ WS /ws/media-stream ↓
 *   MediaHandler (mulaw 8kHz) ↔ GCP STT + TTS
 *     ↓ EventBus ↓
 *   ConversationManager ↔ Claude session (via chat)
 *
 * Enable: claudio --voice-call
 * Quick dial: claudio call <number>
 * MCP tool: mcp__claudio__call
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { CallSession, CallState } from "../voice-call/types.js";

// ── Module-scoped state ─────────────────────────────────────────────

let ctx: PluginContext | null = null;
let activeCall: CallSession | null = null;

// Lazy-loaded modules (optional deps)
let TwilioClient: typeof import("../voice-call/twilio-client.js").TwilioClient | null = null;
let MediaHandler: typeof import("../voice-call/media-handler.js").MediaHandler | null = null;
let ConversationManager: typeof import("../voice-call/conversation.js").ConversationManager | null = null;
let NgrokTunnel: typeof import("../voice-call/tunnel.js").NgrokTunnel | null = null;
let GcpSttProvider: typeof import("../voice-call/stt-gcp.js").GcpSttProvider | null = null;
let GcpTtsProvider: typeof import("../voice-call/tts-gcp.js").GcpTtsProvider | null = null;

// Instances
let twilioClient: InstanceType<typeof import("../voice-call/twilio-client.js").TwilioClient> | null = null;
let tunnel: InstanceType<typeof import("../voice-call/tunnel.js").NgrokTunnel> | null = null;
let sttProvider: InstanceType<typeof import("../voice-call/stt-gcp.js").GcpSttProvider> | null = null;
let ttsProvider: InstanceType<typeof import("../voice-call/tts-gcp.js").GcpTtsProvider> | null = null;
let conversation: InstanceType<typeof import("../voice-call/conversation.js").ConversationManager> | null = null;
let mediaHandler: InstanceType<typeof import("../voice-call/media-handler.js").MediaHandler> | null = null;

let defaultTo = "";
let busCleanups: Array<() => void> = [];

// ── Plugin ──────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "voice-call",
  description: "Voice calls",

  order: { priority: 0, after: ["web-server"] },

  flags: [
    { name: "--voice-call", type: "boolean", description: "Enable voice call support (requires Twilio + GCP)", default: false },
  ],

  subcommands: {
    call: {
      description: "Start a voice conversation by calling a phone number",
      usage: "  claudio call [number]           Call for voice conversation",
      async handler(args, pluginCtx) {
        const to = args[0] || defaultTo;
        if (!to) {
          console.error("[voice] No phone number provided (set CLAUDIO_DEFAULT_CALL_NUMBER env var or pass a number)");
          return;
        }
        // Emit call request on bus — init handler picks it up
        pluginCtx.bus.emit("voice.call.request", {
          to,
          message: "Hey, I'm calling from Claudio. What's up?",
          fromSession: "main",
        });
        // Fall through to Claude (return args that make sense)
        return ["--resume"];
      },
    },
  },

  async init(pluginCtx) {
    ctx = pluginCtx;

    if (!pluginCtx.flags["--voice-call"]) return;

    // Load modules dynamically
    try {
      const [twilioMod, mediaHandlerMod, conversationMod, tunnelMod, sttMod, ttsMod, secretsMod] = await Promise.all([
        import("../voice-call/twilio-client.js"),
        import("../voice-call/media-handler.js"),
        import("../voice-call/conversation.js"),
        import("../voice-call/tunnel.js"),
        import("../voice-call/stt-gcp.js"),
        import("../voice-call/tts-gcp.js"),
        import("../voice-call/secrets.js"),
      ]);

      TwilioClient = twilioMod.TwilioClient;
      MediaHandler = mediaHandlerMod.MediaHandler;
      ConversationManager = conversationMod.ConversationManager;
      NgrokTunnel = tunnelMod.NgrokTunnel;
      GcpSttProvider = sttMod.GcpSttProvider;
      GcpTtsProvider = ttsMod.GcpTtsProvider;

      // Load secrets
      const twilioSecrets = secretsMod.loadTwilioSecrets();
      const gcpSecrets = secretsMod.loadGcpSecrets();

      if (!twilioSecrets) {
        console.error("[voice] Twilio secrets not found. Create ~/.secrets/twilio.env with TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, CLAUDIO_DEFAULT_CALL_NUMBER");
        return;
      }
      if (!gcpSecrets) {
        console.error("[voice] GCP service account not found. Create ~/.secrets/gcp-service-account.json or set GOOGLE_APPLICATION_CREDENTIALS");
        return;
      }

      defaultTo = twilioSecrets.defaultTo;

      // Initialize providers
      sttProvider = new GcpSttProvider(gcpSecrets.keyFilePath);
      await sttProvider.init();

      ttsProvider = new GcpTtsProvider(gcpSecrets.keyFilePath);
      await ttsProvider.init();

      twilioClient = new TwilioClient(twilioSecrets);

      // Start ngrok tunnel (web server port from bus)
      const webUrl = pluginCtx.bus.get("web.url") as string | undefined;
      const webPort = webUrl ? parseInt(new URL(webUrl).port, 10) : 3100;
      // Optional — paid ngrok accounts can pin a subdomain via NGROK_DOMAIN.
      // If unset, ngrok assigns a random URL per session.
      const ngrokDomain = process.env.NGROK_DOMAIN;
      tunnel = new NgrokTunnel(webPort, ngrokDomain);

      try {
        const tunnelUrl = await tunnel.start();
        console.error(`[voice] ngrok tunnel: ${tunnelUrl}`);
      } catch (err: unknown) {
        console.error(`[voice] ngrok failed: ${err instanceof Error ? err.message : "unknown"}. Voice calls disabled.`);
        tunnel = null;
        return;
      }

      // Initialize conversation manager
      conversation = new ConversationManager({
        bus: pluginCtx.bus,
        ttsProvider,
      });

      // Register the WS upgrade handler on bus (web-server reads this)
      pluginCtx.bus.set("voice.wsHandler", handleMediaWs);
      pluginCtx.bus.set("voice.twimlHandler", handleTwiml);
      pluginCtx.bus.set("voice.statusHandler", handleStatus);
      pluginCtx.bus.set("voice.activeHandler", handleActive);

      // Listen for call requests
      const onCallRequest = (data?: unknown) => {
        const d = data as { to?: string; message?: string; fromSession?: string } | undefined;
        if (d) initiateCall(d.to, d.message, d.fromSession).catch((err: Error) => {
          console.error(`[voice] call failed: ${err.message}`);
        });
      };
      pluginCtx.bus.on("voice.call.request", onCallRequest);
      busCleanups.push(() => pluginCtx.bus.off("voice.call.request", onCallRequest));

      // Route human speech transcripts to Claude's PTY
      // ConversationManager emits voice.human.said → we write a <voice-call> prompt to the PTY
      const onHumanSaid = (data?: unknown) => {
        const d = data as { text?: string; fromSession?: string } | undefined;
        if (!d?.text || !d.fromSession) return;
        sendToClaudeSession(d.fromSession, d.text);
      };
      pluginCtx.bus.on("voice.human.said", onHumanSaid);
      busCleanups.push(() => pluginCtx.bus.off("voice.human.said", onHumanSaid));

      // Register speak handler on bus — web server calls this via /api/voice/speak
      // Claude calls mcp__claudio__speak → HTTP → this handler → TTS → Twilio
      pluginCtx.bus.set("voice.speakHandler", async (text: string) => {
        if (!activeCall || !conversation) {
          throw new Error("No active voice call");
        }
        console.error(`[voice:speak] speaking: "${text.slice(0, 80)}..."`);
        // Route directly to conversation manager for TTS + playback
        const sessionId = activeCall.fromSession;
        pluginCtx.bus.emit(`voice.response.${sessionId}`, { text });
      });

      const { console: cc } = await import("../console.js");
      cc.info("Voice call plugin ready");

    } catch (err: unknown) {
      console.error(`[voice] init failed: ${err instanceof Error ? err.message : "unknown"}`);
    }
  },

  async destroy() {
    // Hang up active call
    if (activeCall && twilioClient) {
      try { await twilioClient.hangup(activeCall.callSid); } catch { /* best effort */ }
    }
    activeCall = null;

    // Stop conversation
    if (conversation) {
      conversation.stop();
      conversation = null;
    }

    // Close media handler
    if (mediaHandler) {
      mediaHandler.close();
      mediaHandler = null;
    }

    // Stop tunnel
    if (tunnel) {
      tunnel.stop();
      tunnel = null;
    }

    // Clean up bus listeners
    for (const cleanup of busCleanups) cleanup();
    busCleanups = [];

    // Clear bus state
    if (ctx) {
      ctx.bus.set("voice.wsHandler", null);
      ctx.bus.set("voice.twimlHandler", null);
      ctx.bus.set("voice.statusHandler", null);
      ctx.bus.set("voice.activeHandler", null);
      ctx.bus.set("voice.speakHandler", null);
    }

    ctx = null;
  },
};

// ── Call lifecycle ──────────────────────────────────────────────────

async function initiateCall(to?: string, message?: string, fromSession?: string): Promise<void> {
  if (!twilioClient || !tunnel?.url) {
    throw new Error("Voice call plugin not initialized or ngrok tunnel not running");
  }

  if (activeCall && activeCall.state !== "ended" && activeCall.state !== "error") {
    throw new Error("A call is already active. Hang up first.");
  }

  const target = to || defaultTo;
  if (!target) throw new Error("No phone number specified");

  const session = fromSession || "main";
  const greeting = message || "Hey, this is Claude calling from Claudio. What can I do for you?";

  // Create call session
  activeCall = {
    callSid: "", // Filled after Twilio responds
    streamSid: null,
    state: "initiating",
    fromSession: session,
    to: target,
    startedAt: Date.now(),
    transcript: [],
  };

  ctx?.bus.emit("voice.state", { state: "initiating" });
  ctx?.bus.set("voice.activeCall", activeCall);

  // Place the call via Twilio
  const callSid = await twilioClient.makeCall(target, tunnel.url);
  activeCall.callSid = callSid;
  activeCall.state = "ringing";
  ctx?.bus.emit("voice.state", { state: "ringing", callSid });

  // Store greeting for when media stream connects
  ctx?.bus.set("voice.pendingGreeting", greeting);
}

/** Handle WS upgrade for /ws/media-stream */
function handleMediaWs(ws: unknown): void {
  if (!ctx || !sttProvider || !MediaHandler || !conversation || !activeCall) return;

  const WebSocket = ws as import("ws").WebSocket;
  mediaHandler = new MediaHandler(WebSocket, {
    sttProvider,
    bus: ctx.bus,
  });

  // When Twilio connects the media stream, start conversation
  const onConnected = (data?: unknown) => {
    const d = data as { callSid: string; streamSid: string } | undefined;
    if (!d || !activeCall || !mediaHandler) return;

    activeCall.streamSid = d.streamSid;
    activeCall.state = "connected";
    ctx?.bus.emit("voice.state", { state: "connected", callSid: d.callSid });

    // Start conversation manager
    conversation!.start(mediaHandler, activeCall);

    // Speak the pending greeting
    const greeting = ctx?.bus.get("voice.pendingGreeting") as string | undefined;
    if (greeting) {
      conversation!.speakGreeting(greeting).catch(() => { /* ignore */ });
      ctx?.bus.set("voice.pendingGreeting", null);
    }
  };
  ctx.bus.on("voice.connected", onConnected);
  busCleanups.push(() => ctx?.bus.off("voice.connected", onConnected));
}

/** Handle POST /api/voice/twiml (Twilio webhook — returns TwiML) */
function handleTwiml(): string | null {
  if (!tunnel?.url) return null;
  const { generateStreamTwiml } = require("../voice-call/twilio-client.js") as typeof import("../voice-call/twilio-client.js");
  return generateStreamTwiml(tunnel.url);
}

/** Handle POST /api/voice/status (Twilio status callback) */
function handleStatus(body: Record<string, unknown>): void {
  const status = body.CallStatus as string | undefined;
  const callSid = body.CallSid as string | undefined;

  if (!activeCall || activeCall.callSid !== callSid) return;

  const stateMap: Record<string, CallState> = {
    initiated: "initiating",
    ringing: "ringing",
    "in-progress": "conversation",
    completed: "ended",
    busy: "ended",
    "no-answer": "ended",
    canceled: "ended",
    failed: "error",
  };

  const newState = stateMap[status ?? ""] ?? activeCall.state;
  activeCall.state = newState;
  ctx?.bus.emit("voice.state", { state: newState, callSid });

  if (newState === "ended" || newState === "error") {
    conversation?.stop();
    mediaHandler?.close();
    mediaHandler = null;
    ctx?.bus.set("voice.activeCall", null);
  }
}

/** Handle GET /api/voice/active */
function handleActive(): Record<string, unknown> | null {
  if (!activeCall) return null;
  return {
    callSid: activeCall.callSid,
    state: activeCall.state,
    to: activeCall.to,
    fromSession: activeCall.fromSession,
    startedAt: activeCall.startedAt,
    transcriptCount: activeCall.transcript.length,
  };
}

/** Send human speech to Claude by writing directly to the session PTY */
function sendToClaudeSession(sessionId: string, text: string): void {
  if (!ctx) return;

  // Don't inject during hot reload or shutdown
  if (ctx.bus.get("hot-reload.active") || ctx.bus.get("claudio.shutting-down")) {
    console.error(`[voice:pty] skipping PTY write — reload/shutdown in progress`);
    return;
  }

  console.error(`[voice:pty] sendToClaudeSession("${sessionId}", "${text.slice(0, 60)}...")`);

  // Get session manager from bus (same pattern as web-server.ts)
  const manager = ctx.bus.get("sessions.manager") as { sessions: Map<string, { pty: { write: (s: string) => void }; exitCode?: number }> } | undefined;
  if (!manager) {
    console.error("[voice:pty] session manager not available on bus");
    return;
  }

  const session = manager.sessions.get(sessionId);
  if (!session || session.exitCode !== undefined) {
    console.error(`[voice:pty] session "${sessionId}" not found or exited`);
    return;
  }

  const prompt = `<voice-call>\nThe user said on the phone: "${text}"\n\nYou are on a live phone call. Use the mcp__claudio__speak tool to respond. Keep it short and natural (1-3 sentences). Do NOT just type text — you MUST call the speak tool for them to hear you.\n</voice-call>`;

  console.error(`[voice:pty] writing prompt to PTY (${prompt.length} chars)`);
  // Write directly to PTY: Ctrl+U (clear line), prompt, Enter
  session.pty.write("\x15");
  setTimeout(() => {
    if (!ctx || ctx.bus.get("hot-reload.active") || ctx.bus.get("claudio.shutting-down")) return;
    session.pty.write(prompt);
    setTimeout(() => {
      if (!ctx || ctx.bus.get("hot-reload.active") || ctx.bus.get("claudio.shutting-down")) return;
      session.pty.write("\r");
    }, 100);
  }, 50);
}

export default plugin;
