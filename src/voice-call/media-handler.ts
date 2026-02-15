/**
 * Twilio Media Streams WebSocket handler.
 *
 * Handles the Twilio WS protocol:
 * - connected → handshake
 * - start → stream metadata (callSid, streamSid)
 * - media → base64 mulaw audio → decode → write to STT
 * - stop → stream ended
 *
 * Outbound: sends media (base64 mulaw from TTS) and mark messages.
 */

import type { WebSocket } from "ws";
import type { EventBus } from "../event-bus.js";
import type { SttStream, SttStreamConfig, SttProvider, TwilioMediaMessage } from "./types.js";

export interface MediaHandlerConfig {
  sttProvider: SttProvider;
  bus: EventBus;
  sttConfig?: Partial<SttStreamConfig>;
}

export class MediaHandler {
  private ws: WebSocket;
  private bus: EventBus;
  private sttStream: SttStream | null = null;
  private sttProvider: SttProvider;
  private sttConfig: SttStreamConfig;
  private _streamSid: string | null = null;
  private _callSid: string | null = null;
  private markCounter = 0;

  constructor(ws: WebSocket, config: MediaHandlerConfig) {
    this.ws = ws;
    this.bus = config.bus;
    this.sttProvider = config.sttProvider;
    this.sttConfig = {
      encoding: "MULAW",
      sampleRate: 8000,
      languageCode: config.sttConfig?.languageCode ?? "en-US",
      interimResults: config.sttConfig?.interimResults ?? true,
    };

    this.ws.on("message", (data) => this.handleMessage(data));
    this.ws.on("close", () => this.handleClose());
    this.ws.on("error", (err) => {
      console.error(`[voice] media ws error: ${err.message}`);
    });
  }

  get streamSid(): string | null {
    return this._streamSid;
  }

  get callSid(): string | null {
    return this._callSid;
  }

  /** Send TTS audio to Twilio as base64 mulaw */
  sendAudio(audio: Buffer): void {
    if (!this._streamSid || this.ws.readyState !== 1) {
      console.error(`[voice:media] sendAudio SKIPPED: streamSid=${this._streamSid} wsState=${this.ws.readyState}`);
      return;
    }
    console.error(`[voice:media] sendAudio: ${audio.length} bytes (${Math.ceil(audio.length / 8000 * 1000)}ms)`);

    // Chunk into ~20ms frames (160 bytes at 8kHz mulaw)
    const chunkSize = 160;
    for (let i = 0; i < audio.length; i += chunkSize) {
      const chunk = audio.subarray(i, Math.min(i + chunkSize, audio.length));
      const msg = JSON.stringify({
        event: "media",
        streamSid: this._streamSid,
        media: { payload: chunk.toString("base64") },
      });
      this.ws.send(msg);
    }
  }

  /** Send a mark message to track playback position */
  sendMark(name?: string): string {
    const markName = name ?? `mark-${++this.markCounter}`;
    if (this._streamSid && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({
        event: "mark",
        streamSid: this._streamSid,
        mark: { name: markName },
      }));
    }
    return markName;
  }

  /** Clear any queued audio on Twilio side */
  clearAudio(): void {
    if (this._streamSid && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify({
        event: "clear",
        streamSid: this._streamSid,
      }));
    }
  }

  /** Close the WebSocket */
  close(): void {
    this.cleanup();
    if (this.ws.readyState === 1) {
      this.ws.close();
    }
  }

  private handleMessage(raw: unknown): void {
    let msg: TwilioMediaMessage;
    try {
      const str = typeof raw === "string" ? raw : (raw as Buffer).toString("utf-8");
      msg = JSON.parse(str);
    } catch {
      return; // Ignore unparseable messages
    }

    switch (msg.event) {
      case "connected":
        console.error("[voice:media] WS connected");
        this.bus.emit("voice.ws.connected");
        break;

      case "start":
        this._streamSid = msg.start.streamSid;
        this._callSid = msg.start.callSid;
        console.error(`[voice:media] stream started: callSid=${msg.start.callSid} streamSid=${msg.start.streamSid}`);
        this.startStt();
        this.bus.emit("voice.connected", {
          callSid: msg.start.callSid,
          streamSid: msg.start.streamSid,
        });
        break;

      case "media":
        if (this.sttStream) {
          const audio = Buffer.from(msg.media.payload, "base64");
          this.sttStream.write(audio);
        }
        break;

      case "stop":
        console.error("[voice:media] stream stopped");
        this.bus.emit("voice.ended", {
          callSid: msg.stop.callSid,
          reason: "stream_stopped",
        });
        this.cleanup();
        break;
    }
  }

  private startStt(): void {
    console.error("[voice:media] starting STT stream");
    this.sttStream = this.sttProvider.createStream(this.sttConfig);

    this.sttStream.on("transcript", (text: string, isFinal: boolean) => {
      console.error(`[voice:stt] transcript (final=${isFinal}): "${text}"`);
      this.bus.emit("voice.transcript", { text, isFinal });
    });

    this.sttStream.on("error", (err: Error) => {
      console.error(`[voice] stt error: ${err.message}`);
    });
  }

  private handleClose(): void {
    this.bus.emit("voice.ended", {
      callSid: this._callSid,
      reason: "ws_closed",
    });
    this.cleanup();
  }

  private cleanup(): void {
    if (this.sttStream) {
      this.sttStream.end();
      this.sttStream = null;
    }
  }
}
