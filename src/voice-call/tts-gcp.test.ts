import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock client instance — shared across tests via closure
let mockClient: { synthesizeSpeech: ReturnType<typeof vi.fn> };

vi.mock("@google-cloud/text-to-speech", () => {
  class MockTextToSpeechClient {
    constructor() {
      return mockClient;
    }
  }
  return {
    default: { TextToSpeechClient: MockTextToSpeechClient },
    TextToSpeechClient: MockTextToSpeechClient,
  };
});

import { GcpTtsProvider } from "./tts-gcp.js";

describe("GcpTtsProvider", () => {
  let provider: GcpTtsProvider;

  beforeEach(async () => {
    mockClient = { synthesizeSpeech: vi.fn() };
    provider = new GcpTtsProvider("/fake/key.json");
    await provider.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("synthesizes text to mulaw buffer", async () => {
    const fakeAudio = Buffer.from("fake-mulaw-audio");
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: fakeAudio }]);

    const result = await provider.synthesize("Hello world");
    expect(result).toBeInstanceOf(Buffer);
    expect(result).toEqual(fakeAudio);
  });

  it("requests MULAW encoding at 8kHz", async () => {
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    await provider.synthesize("Test");

    const request = mockClient.synthesizeSpeech.mock.calls[0][0];
    expect(request.audioConfig.audioEncoding).toBe("MULAW");
    expect(request.audioConfig.sampleRateHertz).toBe(8000);
  });

  it("uses default voice (en-US-Neural2-F)", async () => {
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    await provider.synthesize("Test");

    const request = mockClient.synthesizeSpeech.mock.calls[0][0];
    expect(request.voice.name).toBe("en-US-Neural2-F");
    expect(request.voice.languageCode).toBe("en-US");
  });

  it("accepts custom voice config", async () => {
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    await provider.synthesize("Test", { voice: "en-GB-Neural2-A", speakingRate: 1.2 });

    const request = mockClient.synthesizeSpeech.mock.calls[0][0];
    expect(request.voice.name).toBe("en-GB-Neural2-A");
    expect(request.voice.languageCode).toBe("en-GB");
    expect(request.audioConfig.speakingRate).toBe(1.2);
  });

  it("truncates text to 5000 chars", async () => {
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    const longText = "x".repeat(10000);
    await provider.synthesize(longText);

    const request = mockClient.synthesizeSpeech.mock.calls[0][0];
    expect(request.input.text).toHaveLength(5000);
  });

  it("handles Uint8Array response", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: bytes }]);

    const result = await provider.synthesize("Test");
    expect(result).toBeInstanceOf(Buffer);
    expect(result).toEqual(Buffer.from(bytes));
  });

  it("handles base64 string response", async () => {
    const base64 = Buffer.from("audio-data").toString("base64");
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: base64 }]);

    const result = await provider.synthesize("Test");
    expect(result).toBeInstanceOf(Buffer);
    expect(result.toString()).toBe("audio-data");
  });

  it("throws if not initialized", async () => {
    const uninit = new GcpTtsProvider();
    await expect(uninit.synthesize("Test")).rejects.toThrow("not initialized");
  });

  it("default speaking rate is 1.0", async () => {
    mockClient.synthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    await provider.synthesize("Test");

    const request = mockClient.synthesizeSpeech.mock.calls[0][0];
    expect(request.audioConfig.speakingRate).toBe(1.0);
  });
});
