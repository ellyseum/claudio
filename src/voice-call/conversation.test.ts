import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ConversationManager } from "./conversation.js";
import type { TtsProvider, CallSession } from "./types.js";
import type { EventBus } from "../event-bus.js";

vi.mock("node:fs", () => ({
  appendFileSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

function createMockBus(): EventBus {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  const state = new Map<string, unknown>();
  return {
    emit(event, data) {
      const cbs = listeners.get(event);
      if (cbs) for (const cb of [...cbs]) cb(data);
    },
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb);
    },
    off(event, cb) { listeners.get(event)?.delete(cb); },
    get(key) { return state.get(key); },
    set(key, value) { state.set(key, value); },
    getByPrefix(prefix) {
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
    synthesize: vi.fn().mockResolvedValue(Buffer.alloc(8000)), // 1 second of audio at 8kHz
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

describe("ConversationManager", () => {
  let bus: EventBus;
  let tts: TtsProvider;
  let mediaHandler: ReturnType<typeof createMockMediaHandler>;

  beforeEach(() => {
    vi.useFakeTimers();
    bus = createMockBus();
    tts = createMockTts();
    mediaHandler = createMockMediaHandler();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("starts in idle state", () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    expect(mgr.state).toBe("idle");
  });

  it("transitions to listening on start", () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());
    expect(mgr.state).toBe("listening");
  });

  it("emits voice.state on start", () => {
    const states: unknown[] = [];
    bus.on("voice.state", (d) => states.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    expect(states).toEqual([{ state: "listening", callSid: "CA456" }]);
  });

  it("transitions to processing on final transcript", () => {
    const events: unknown[] = [];
    bus.on("voice.human.said", (d) => events.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    // Emit a final transcript
    bus.emit("voice.transcript", { text: "hello Claude", isFinal: true });

    // Wait for debounce
    vi.advanceTimersByTime(1100);

    expect(mgr.state).toBe("processing");
    expect(events).toHaveLength(1);
    expect((events[0] as Record<string, unknown>).text).toBe("hello Claude");
  });

  it("ignores non-final transcripts for sending", () => {
    const events: unknown[] = [];
    bus.on("voice.human.said", (d) => events.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    bus.emit("voice.transcript", { text: "hel", isFinal: false });
    vi.advanceTimersByTime(1100);

    expect(events).toHaveLength(0);
    expect(mgr.state).toBe("listening");
  });

  it("accumulates multiple final transcripts before sending", () => {
    const events: unknown[] = [];
    bus.on("voice.human.said", (d) => events.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    // Two quick final transcripts
    bus.emit("voice.transcript", { text: "hello", isFinal: true });
    vi.advanceTimersByTime(500); // Within debounce window
    bus.emit("voice.transcript", { text: "Claude", isFinal: true });
    vi.advanceTimersByTime(1100); // After debounce

    expect(events).toHaveLength(1);
    expect((events[0] as Record<string, unknown>).text).toBe("hello Claude");
  });

  it("transitions to speaking when Claude responds", async () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    const session = createCallSession("test-session");
    mgr.start(mediaHandler as never, session);

    // Simulate transcript → processing
    bus.emit("voice.transcript", { text: "hello", isFinal: true });
    vi.advanceTimersByTime(1100);
    expect(mgr.state).toBe("processing");

    // Claude responds
    bus.emit("voice.response.test-session", { text: "Hey Jocelyn!" });

    // Wait for async TTS
    await vi.advanceTimersByTimeAsync(100);

    expect(mgr.state).toBe("speaking");
    expect(tts.synthesize).toHaveBeenCalledWith("Hey Jocelyn!", { voice: undefined });
    expect(mediaHandler.sendAudio).toHaveBeenCalled();
  });

  it("barge-in: clears audio and returns to listening", () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    // Force to speaking state by directly manipulating
    (mgr as unknown as { _state: string })._state = "speaking";

    // Human speaks during TTS playback
    bus.emit("voice.transcript", { text: "wait", isFinal: true });

    expect(mediaHandler.clearAudio).toHaveBeenCalled();
    expect(mgr.state).toBe("listening");
  });

  it("silence timeout prompts user", async () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts, silenceTimeoutMs: 5000 });
    mgr.start(mediaHandler as never, createCallSession());

    // Advance past silence timeout
    await vi.advanceTimersByTimeAsync(5100);

    // Should have synthesized "Are you still there?"
    expect(tts.synthesize).toHaveBeenCalledWith("Are you still there?", expect.anything());
  });

  it("silence timer resets on transcript", async () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts, silenceTimeoutMs: 5000 });
    mgr.start(mediaHandler as never, createCallSession());

    // Advance 3 seconds
    vi.advanceTimersByTime(3000);

    // Human speaks — resets timer
    bus.emit("voice.transcript", { text: "hmm", isFinal: false });

    // Advance another 3 seconds (would have triggered if not reset)
    await vi.advanceTimersByTimeAsync(3000);

    // Should NOT have prompted yet (timer was reset)
    expect(tts.synthesize).not.toHaveBeenCalled();
  });

  it("stop cleans up listeners and resets state", () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());
    expect(mgr.state).toBe("listening");

    mgr.stop();
    expect(mgr.state).toBe("idle");
    expect(mgr.callSession).toBeNull();
  });

  it("call ended event triggers stop", () => {
    const states: unknown[] = [];
    bus.on("voice.state", (d) => states.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    bus.emit("voice.ended", { callSid: "CA456" });

    expect(mgr.state).toBe("idle");
    expect(states[states.length - 1]).toEqual({ state: "idle" });
  });

  it("speakGreeting synthesizes and sends audio", async () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    await mgr.speakGreeting("Hello Jocelyn!");

    expect(tts.synthesize).toHaveBeenCalledWith("Hello Jocelyn!", { voice: undefined });
    expect(mediaHandler.sendAudio).toHaveBeenCalled();
    expect(mgr.state).toBe("speaking");
  });

  it("speakGreeting transitions to listening after playback time", async () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    mgr.start(mediaHandler as never, createCallSession());

    await mgr.speakGreeting("Hello!");

    // Advance past estimated playback time (8000 bytes / 8000 = 1 second)
    vi.advanceTimersByTime(1100);

    expect(mgr.state).toBe("listening");
  });

  it("logs transcript entries to call session", () => {
    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    const session = createCallSession();
    mgr.start(mediaHandler as never, session);

    bus.emit("voice.transcript", { text: "test message", isFinal: true });
    vi.advanceTimersByTime(1100);

    expect(session.transcript).toHaveLength(1);
    expect(session.transcript[0].role).toBe("human");
    expect(session.transcript[0].text).toBe("test message");
  });

  it("handles TTS error gracefully — falls back to listening", async () => {
    vi.mocked(tts.synthesize).mockRejectedValueOnce(new Error("TTS quota exceeded"));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    const session = createCallSession("test-session");
    mgr.start(mediaHandler as never, session);

    // Force to processing
    bus.emit("voice.transcript", { text: "hello", isFinal: true });
    vi.advanceTimersByTime(1100);

    // Claude responds — TTS will fail
    bus.emit("voice.response.test-session", { text: "response" });
    await vi.advanceTimersByTimeAsync(100);

    expect(mgr.state).toBe("listening");
  });

  it("ignores transcripts when not in a call", () => {
    const events: unknown[] = [];
    bus.on("voice.human.said", (d) => events.push(d));

    const mgr = new ConversationManager({ bus, ttsProvider: tts });
    // Don't start — no active call

    bus.emit("voice.transcript", { text: "orphan", isFinal: true });
    vi.advanceTimersByTime(1100);

    // No events should fire — conversation manager is idle
    expect(events).toHaveLength(0);
  });
});
