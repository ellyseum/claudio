import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { MediaHandler } from "./media-handler.js";
import type { SttProvider, SttStream, SttStreamConfig } from "./types.js";
import type { EventBus } from "../event-bus.js";

function createMockWs(): EventEmitter & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  readyState: number;
} {
  const ws = new EventEmitter() as EventEmitter & {
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    readyState: number;
  };
  ws.send = vi.fn();
  ws.close = vi.fn();
  ws.readyState = 1; // OPEN
  return ws;
}

function createMockBus(): EventBus {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  const state = new Map<string, unknown>();
  return {
    emit(event, data) {
      const cbs = listeners.get(event);
      if (cbs) for (const cb of cbs) cb(data);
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

function createMockSttStream(): SttStream & EventEmitter {
  const stream = new EventEmitter() as SttStream & EventEmitter;
  stream.write = vi.fn();
  stream.end = vi.fn();
  stream.restart = vi.fn().mockReturnValue(stream);
  return stream;
}

function createMockSttProvider(stream: SttStream): SttProvider {
  return {
    createStream: vi.fn().mockReturnValue(stream),
  };
}

describe("MediaHandler", () => {
  let ws: ReturnType<typeof createMockWs>;
  let bus: EventBus;
  let sttStream: ReturnType<typeof createMockSttStream>;
  let sttProvider: SttProvider;

  beforeEach(() => {
    ws = createMockWs();
    bus = createMockBus();
    sttStream = createMockSttStream();
    sttProvider = createMockSttProvider(sttStream);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("handles connected event", () => {
    const events: string[] = [];
    bus.on("voice.ws.connected", () => events.push("connected"));

    new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({ event: "connected", protocol: "Call", version: "0.2.0" }));
    expect(events).toEqual(["connected"]);
  });

  it("handles start event — sets streamSid/callSid and starts STT", () => {
    const events: unknown[] = [];
    bus.on("voice.connected", (d) => events.push(d));

    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({
      event: "start",
      start: {
        streamSid: "MZ123",
        callSid: "CA456",
        accountSid: "AC789",
        tracks: ["inbound"],
        mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 },
      },
    }));

    expect(handler.streamSid).toBe("MZ123");
    expect(handler.callSid).toBe("CA456");
    expect(sttProvider.createStream).toHaveBeenCalled();
    expect(events).toEqual([{ callSid: "CA456", streamSid: "MZ123" }]);
  });

  it("handles media event — decodes base64 and writes to STT", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    // Start first to initialize STT
    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    // Send media
    const payload = Buffer.from("audio-data").toString("base64");
    ws.emit("message", JSON.stringify({
      event: "media",
      media: { track: "inbound", chunk: "1", timestamp: "100", payload },
    }));

    expect(sttStream.write).toHaveBeenCalledWith(Buffer.from("audio-data"));
  });

  it("handles stop event — emits ended and cleans up STT", () => {
    const events: unknown[] = [];
    bus.on("voice.ended", (d) => events.push(d));

    new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    // Start
    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    // Stop
    ws.emit("message", JSON.stringify({
      event: "stop",
      stop: { accountSid: "AC789", callSid: "CA456" },
    }));

    expect(events).toEqual([{ callSid: "CA456", reason: "stream_stopped" }]);
    expect(sttStream.end).toHaveBeenCalled();
  });

  it("sendAudio chunks audio into 160-byte frames", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    // Start to set streamSid
    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    // Send 320 bytes of audio (should be 2 chunks)
    const audio = Buffer.alloc(320, 0xFF);
    handler.sendAudio(audio);

    expect(ws.send).toHaveBeenCalledTimes(2);

    // Verify each chunk is a valid JSON media message
    const msg1 = JSON.parse(ws.send.mock.calls[0][0] as string);
    expect(msg1.event).toBe("media");
    expect(msg1.streamSid).toBe("MZ123");
    expect(Buffer.from(msg1.media.payload, "base64")).toHaveLength(160);
  });

  it("sendMark sends mark message", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    const markName = handler.sendMark("test-mark");
    expect(markName).toBe("test-mark");

    const msg = JSON.parse(ws.send.mock.calls[0][0] as string);
    expect(msg.event).toBe("mark");
    expect(msg.mark.name).toBe("test-mark");
  });

  it("sendMark auto-generates name if not provided", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    const markName = handler.sendMark();
    expect(markName).toMatch(/^mark-\d+$/);
  });

  it("clearAudio sends clear message", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    handler.clearAudio();

    const msg = JSON.parse(ws.send.mock.calls[0][0] as string);
    expect(msg.event).toBe("clear");
    expect(msg.streamSid).toBe("MZ123");
  });

  it("does not send audio if WS is not open", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    ws.readyState = 3; // CLOSED
    handler.sendAudio(Buffer.alloc(160));
    // Only mark/clear sends should have happened, not media
    // Actually no sends should happen because readyState check is in sendAudio
    expect(ws.send).not.toHaveBeenCalled();
  });

  it("ignores unparseable messages", () => {
    new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });
    // Should not throw
    ws.emit("message", "not json");
    ws.emit("message", Buffer.from("also not json"));
  });

  it("handles WS close — emits voice.ended", () => {
    const events: unknown[] = [];
    bus.on("voice.ended", (d) => events.push(d));

    new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    ws.emit("close");
    expect(events).toEqual([{ callSid: null, reason: "ws_closed" }]);
  });

  it("close() ends STT stream and closes WS", () => {
    const handler = new MediaHandler(ws as unknown as import("ws").WebSocket, { sttProvider, bus });

    // Start STT
    ws.emit("message", JSON.stringify({
      event: "start",
      start: { streamSid: "MZ123", callSid: "CA456", accountSid: "AC789", tracks: ["inbound"], mediaFormat: { encoding: "audio/x-mulaw", sampleRate: 8000, channels: 1 } },
    }));

    handler.close();
    expect(sttStream.end).toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalled();
  });
});
