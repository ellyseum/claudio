import { describe, it, expect } from "vitest";
import type {
  SttProvider,
  SttStream,
  SttStreamConfig,
  TtsProvider,
  TtsConfig,
  CallState,
  CallSession,
  ConversationState,
  TwilioMediaMessage,
} from "./types.js";

describe("voice-call types", () => {
  it("CallState covers all valid states", () => {
    const states: CallState[] = ["initiating", "ringing", "connected", "conversation", "ended", "error"];
    expect(states).toHaveLength(6);
  });

  it("ConversationState covers all valid states", () => {
    const states: ConversationState[] = ["listening", "processing", "speaking", "idle"];
    expect(states).toHaveLength(4);
  });

  it("CallSession shape is correct", () => {
    const session: CallSession = {
      callSid: "CA123",
      streamSid: null,
      state: "initiating",
      fromSession: "main",
      to: "+15551234567",
      startedAt: Date.now(),
      transcript: [],
    };
    expect(session.callSid).toBe("CA123");
    expect(session.streamSid).toBeNull();
    expect(session.transcript).toEqual([]);
  });

  it("SttStreamConfig defaults match Twilio mulaw", () => {
    const config: SttStreamConfig = {
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    };
    expect(config.encoding).toBe("MULAW");
    expect(config.sampleRate).toBe(8000);
  });

  it("TtsConfig is optional", () => {
    const config: TtsConfig = {};
    expect(config.voice).toBeUndefined();
    expect(config.speakingRate).toBeUndefined();
  });

  it("TwilioMediaMessage start event has mediaFormat", () => {
    const msg: TwilioMediaMessage = {
      event: "start",
      start: {
        streamSid: "MZ123",
        callSid: "CA123",
        accountSid: "AC123",
        tracks: ["inbound"],
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      },
    };
    expect(msg.event).toBe("start");
    if (msg.event === "start") {
      expect(msg.start.streamSid).toBe("MZ123");
    }
  });

  it("TwilioMediaMessage media event has base64 payload", () => {
    const msg: TwilioMediaMessage = {
      event: "media",
      media: { track: "inbound", chunk: "1", timestamp: "100", payload: "dGVzdA==" },
    };
    expect(msg.event).toBe("media");
    if (msg.event === "media") {
      expect(Buffer.from(msg.media.payload, "base64").toString()).toBe("test");
    }
  });

  it("SttProvider and TtsProvider are structurally typed", () => {
    // Type-level check: these interfaces can be satisfied by any conforming object
    const mockStt: SttProvider = {
      createStream(_config: SttStreamConfig): SttStream {
        return {
          write: () => {},
          on: () => {},
          end: () => {},
          restart() { return this; },
        };
      },
    };
    expect(typeof mockStt.createStream).toBe("function");

    const mockTts: TtsProvider = {
      async synthesize(_text: string, _config?: TtsConfig): Promise<Buffer> {
        return Buffer.alloc(0);
      },
    };
    expect(typeof mockTts.synthesize).toBe("function");
  });
});
