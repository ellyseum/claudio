/**
 * Integration test: voice call response pipeline.
 *
 * Tests the full chain:
 *   STT transcript → ConversationManager → voice.human.said
 *   → sendToClaudeSession (PTY write) → session parser message
 *   → bridge → voice.response.main → ConversationManager TTS → mediaHandler audio
 *
 * Uses real ConversationManager + mock bus/TTS/media to verify the pipeline
 * end-to-end without Twilio, ngrok, or GCP.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ConversationManager } from "./conversation.js";
import type { TtsProvider, CallSession } from "./types.js";
import type { EventBus } from "../event-bus.js";

vi.mock("node:fs", () => ({
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

// ── Shared mocks ────────────────────────────────────────────────────

function createMockBus(): EventBus & { _listeners: Map<string, Set<(data?: unknown) => void>> } {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  const state = new Map<string, unknown>();
  return {
    _listeners: listeners,
    emit(event: string, data?: unknown) {
      const cbs = listeners.get(event);
      if (cbs) for (const cb of [...cbs]) cb(data);
    },
    on(event: string, cb: (data?: unknown) => void) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb);
    },
    off(event: string, cb: (data?: unknown) => void) { listeners.get(event)?.delete(cb); },
    get(key: string) { return state.get(key); },
    set(key: string, value: unknown) { state.set(key, value); },
    getByPrefix(prefix: string) {
      const result = new Map<string, unknown>();
      for (const [k, v] of state) { if (k.startsWith(prefix)) result.set(k, v); }
      return result;
    },
  };
}

function createMockMediaHandler() {
  return {
    sendAudio: vi.fn(),
    sendMark: vi.fn().mockReturnValue("mark-1"),
    clearAudio: vi.fn(),
    close: vi.fn(),
    streamSid: "MZ123",
    callSid: "CA456",
  };
}

function createMockTts(): TtsProvider {
  return {
    synthesize: vi.fn().mockResolvedValue(Buffer.alloc(8000)), // 1s at 8kHz
  };
}

function createCallSession(fromSession = "main"): CallSession {
  return {
    callSid: "CA456",
    streamSid: "MZ123",
    state: "connected",
    fromSession,
    to: "+15551234567",
    startedAt: Date.now(),
    transcript: [],
  };
}

// ── Integration tests ───────────────────────────────────────────────

describe("voice pipeline integration", () => {
  let bus: ReturnType<typeof createMockBus>;
  let tts: TtsProvider;
  let mediaHandler: ReturnType<typeof createMockMediaHandler>;
  let conversation: ConversationManager;

  beforeEach(() => {
    vi.useFakeTimers();
    bus = createMockBus();
    tts = createMockTts();
    mediaHandler = createMockMediaHandler();
    conversation = new ConversationManager({ bus, ttsProvider: tts });
  });

  afterEach(() => {
    conversation.stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Simulates the bridge from voice-call.ts plugin:
   * When session.message fires, forward to voice.response.{sessionId}
   */
  function installBridge(activeCall: { fromSession: string; state: string }) {
    bus.on("session.message", (data?: unknown) => {
      if (activeCall.state === "ended" || activeCall.state === "error") return;
      const text = data as string | undefined;
      if (!text) return;
      bus.emit(`voice.response.${activeCall.fromSession}`, { text });
    });
  }

  /**
   * Simulates sendToClaudeSession writing to PTY.
   * In the real system, Claude processes the prompt and the session parser
   * emits session.message with the response text.
   *
   * Here we simulate that by listening for voice.human.said, then
   * emitting session.message as if the parser detected Claude's response.
   */
  function installPtySimulator(claudeResponse: string) {
    bus.on("voice.human.said", () => {
      // Simulate: prompt written to PTY → Claude responds → parser emits
      // Small delay to simulate async PTY round-trip
      setTimeout(() => {
        bus.emit("session.message", claudeResponse);
      }, 500);
    });
  }

  it("full pipeline: STT → processing → session.message bridge → TTS → audio", async () => {
    const session = createCallSession("main");
    const activeCall = { fromSession: "main", state: "connected" };

    // Wire up the bridge (simulates voice-call.ts plugin init)
    installBridge(activeCall);

    // Wire up PTY simulator (simulates Claude responding)
    installPtySimulator("Hey, I can hear you loud and clear!");

    // Start conversation manager
    conversation.start(mediaHandler as never, session);
    expect(conversation.state).toBe("listening");

    // 1. STT produces a final transcript
    bus.emit("voice.transcript", { text: "Can you hear me?", isFinal: true });

    // 2. Wait for debounce (1s)
    vi.advanceTimersByTime(1100);
    expect(conversation.state).toBe("processing");

    // 3. Wait for simulated PTY round-trip (500ms)
    await vi.advanceTimersByTimeAsync(600);

    // 4. Verify TTS was called with Claude's response
    expect(tts.synthesize).toHaveBeenCalledWith(
      "Hey, I can hear you loud and clear!",
      { voice: undefined },
    );

    // 5. Verify audio was sent to media handler
    expect(mediaHandler.sendAudio).toHaveBeenCalled();
    expect(conversation.state).toBe("speaking");

    // 6. Wait for playback to finish (8000 bytes / 8000 = 1s)
    vi.advanceTimersByTime(1100);
    expect(conversation.state).toBe("listening");

    // 7. Verify transcript was logged
    expect(session.transcript).toHaveLength(2);
    expect(session.transcript[0]).toMatchObject({ role: "human", text: "Can you hear me?" });
    expect(session.transcript[1]).toMatchObject({ role: "claude", text: "Hey, I can hear you loud and clear!" });
  });

  it("bridge only forwards when call is active", async () => {
    const session = createCallSession("main");
    const activeCall = { fromSession: "main", state: "ended" };

    installBridge(activeCall);
    conversation.start(mediaHandler as never, session);

    // Force to processing state
    bus.emit("voice.transcript", { text: "hello", isFinal: true });
    vi.advanceTimersByTime(1100);
    expect(conversation.state).toBe("processing");

    // session.message fires but call is "ended" — bridge should NOT forward
    bus.emit("session.message", "This should be ignored");
    await vi.advanceTimersByTimeAsync(100);

    // TTS should NOT have been called
    expect(tts.synthesize).not.toHaveBeenCalled();
    // State should still be processing (no response received)
    expect(conversation.state).toBe("processing");
  });

  it("multi-turn: two back-and-forth exchanges", async () => {
    const session = createCallSession("main");
    const activeCall = { fromSession: "main", state: "connected" };
    let responseCount = 0;
    const responses = ["First response!", "Second response!"];

    installBridge(activeCall);

    // Dynamic PTY simulator — different response each time
    bus.on("voice.human.said", () => {
      setTimeout(() => {
        bus.emit("session.message", responses[responseCount++]);
      }, 300);
    });

    conversation.start(mediaHandler as never, session);

    // --- Turn 1 ---
    bus.emit("voice.transcript", { text: "Hello", isFinal: true });
    vi.advanceTimersByTime(1100); // debounce
    await vi.advanceTimersByTimeAsync(400); // PTY round-trip

    expect(tts.synthesize).toHaveBeenCalledWith("First response!", { voice: undefined });
    expect(conversation.state).toBe("speaking");

    // Wait for playback
    vi.advanceTimersByTime(1100);
    expect(conversation.state).toBe("listening");

    // --- Turn 2 ---
    bus.emit("voice.transcript", { text: "How are you?", isFinal: true });
    vi.advanceTimersByTime(1100); // debounce
    await vi.advanceTimersByTimeAsync(400); // PTY round-trip

    expect(tts.synthesize).toHaveBeenCalledWith("Second response!", { voice: undefined });
    expect(conversation.state).toBe("speaking");

    // Verify 4 transcript entries (2 human + 2 claude)
    expect(session.transcript).toHaveLength(4);
    expect(session.transcript.map((t) => t.role)).toEqual(["human", "claude", "human", "claude"]);
  });

  it("barge-in during TTS cancels and returns to listening", async () => {
    const session = createCallSession("main");
    const activeCall = { fromSession: "main", state: "connected" };

    installBridge(activeCall);
    installPtySimulator("Long response that gets interrupted...");

    conversation.start(mediaHandler as never, session);

    // Get to speaking state
    bus.emit("voice.transcript", { text: "talk", isFinal: true });
    vi.advanceTimersByTime(1100);
    await vi.advanceTimersByTimeAsync(600);
    expect(conversation.state).toBe("speaking");

    // Barge-in: human starts speaking while TTS is playing
    bus.emit("voice.transcript", { text: "wait stop", isFinal: true });

    expect(mediaHandler.clearAudio).toHaveBeenCalled();
    expect(conversation.state).toBe("listening");
  });

  it("session.message bridge emits to correct voice.response.{sessionId}", () => {
    const captured: unknown[] = [];
    bus.on("voice.response.my-session", (d) => captured.push(d));

    const activeCall = { fromSession: "my-session", state: "connected" };
    installBridge(activeCall);

    bus.emit("session.message", "Hello from Claude");

    expect(captured).toHaveLength(1);
    expect(captured[0]).toEqual({ text: "Hello from Claude" });
  });

  it("bridge ignores empty/falsy messages", () => {
    const captured: unknown[] = [];
    bus.on("voice.response.main", (d) => captured.push(d));

    const activeCall = { fromSession: "main", state: "connected" };
    installBridge(activeCall);

    bus.emit("session.message", "");
    bus.emit("session.message", undefined);
    bus.emit("session.message", null);

    expect(captured).toHaveLength(0);
  });
});
