import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// Mock client instance — shared across tests via closure
let mockClient: { streamingRecognize: ReturnType<typeof vi.fn> };

vi.mock("@google-cloud/speech", () => {
  class MockSpeechClient {
    constructor() {
      // Return the shared mock client
      return mockClient;
    }
  }
  return {
    default: { SpeechClient: MockSpeechClient },
    SpeechClient: MockSpeechClient,
  };
});

import { GcpSttProvider } from "./stt-gcp.js";

function createMockRecognizeStream() {
  const stream = new EventEmitter() as EventEmitter & {
    write: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  };
  stream.write = vi.fn();
  stream.end = vi.fn();
  stream.destroy = vi.fn();
  return stream;
}

describe("GcpSttProvider", () => {
  let provider: GcpSttProvider;

  beforeEach(async () => {
    mockClient = { streamingRecognize: vi.fn() };
    provider = new GcpSttProvider("/fake/key.json");
    await provider.init();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a streaming recognize stream with config as argument", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    expect(stream).toBeTruthy();
    // v7 API: config passed as arg, SDK handles initial streaming_config message
    expect(mockClient.streamingRecognize).toHaveBeenCalledWith({
      config: {
        encoding: "MULAW",
        sampleRateHertz: 8000,
        languageCode: "en-US",
        enableAutomaticPunctuation: true,
      },
      interimResults: true,
    });
  });

  it("forwards audio writes as raw Buffers to GCP stream", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    const audio = Buffer.from("test-audio");
    stream.write(audio);
    // v7: raw Buffer, NOT {audioContent: audio} — SDK wraps internally
    expect(mockStream.write).toHaveBeenCalledWith(audio);
  });

  it("emits transcript events from GCP data", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    const transcripts: Array<{ text: string; isFinal: boolean }> = [];
    stream.on("transcript", (text: string, isFinal: boolean) => {
      transcripts.push({ text, isFinal });
    });

    mockStream.emit("data", {
      results: [{ alternatives: [{ transcript: "hello world" }], isFinal: true }],
    });

    expect(transcripts).toEqual([{ text: "hello world", isFinal: true }]);
  });

  it("emits interim transcripts", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    const transcripts: Array<{ text: string; isFinal: boolean }> = [];
    stream.on("transcript", (text: string, isFinal: boolean) => {
      transcripts.push({ text, isFinal });
    });

    mockStream.emit("data", {
      results: [{ alternatives: [{ transcript: "hel" }], isFinal: false }],
    });

    expect(transcripts).toEqual([{ text: "hel", isFinal: false }]);
  });

  it("ignores empty results", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    const transcripts: string[] = [];
    stream.on("transcript", (text: string) => transcripts.push(text));

    mockStream.emit("data", { results: [] });
    mockStream.emit("data", { results: [{ alternatives: [] }] });
    mockStream.emit("data", {});

    expect(transcripts).toEqual([]);
  });

  it("ends the GCP stream on end()", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    stream.end();
    expect(mockStream.end).toHaveBeenCalled();
  });

  it("restarts stream seamlessly", () => {
    const mockStream1 = createMockRecognizeStream();
    const mockStream2 = createMockRecognizeStream();
    mockClient.streamingRecognize
      .mockReturnValueOnce(mockStream1)
      .mockReturnValueOnce(mockStream2);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    stream.restart();

    expect(mockStream1.end).toHaveBeenCalled();
    expect(mockClient.streamingRecognize).toHaveBeenCalledTimes(2);

    const audio = Buffer.from("after-restart");
    stream.write(audio);
    expect(mockStream2.write).toHaveBeenCalledWith(audio);
  });

  it("does not write after end()", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    stream.end();
    stream.write(Buffer.from("should-not-reach"));
    expect(mockStream.write).not.toHaveBeenCalled();
  });

  it("throws if createStream called before init", () => {
    const uninitProvider = new GcpSttProvider();
    expect(() => uninitProvider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    })).toThrow("not initialized");
  });

  it("ignores CANCELLED errors during restart", () => {
    const mockStream = createMockRecognizeStream();
    mockClient.streamingRecognize.mockReturnValue(mockStream);

    const stream = provider.createStream({
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: "en-US",
      interimResults: true,
    });

    const errors: Error[] = [];
    stream.on("error", (err: Error) => errors.push(err));

    // CANCELLED error (code 1) — should be ignored
    mockStream.emit("error", { code: 1, message: "CANCELLED" });
    expect(errors).toHaveLength(0);

    // Real error — should propagate
    mockStream.emit("error", new Error("real problem"));
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("real problem");
  });
});
