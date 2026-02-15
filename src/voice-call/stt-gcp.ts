/**
 * GCP Speech-to-Text streaming provider.
 *
 * Uses @google-cloud/speech streamingRecognize() with auto-restart
 * at the 305-second streaming limit — seamless, no audio gap.
 *
 * Optional dependency — dynamically imported at init.
 */

import { EventEmitter } from "node:events";
import type { SttProvider, SttStream, SttStreamConfig } from "./types.js";

// ── Types from GCP SDK (declared locally to avoid hard dep) ─────────

interface GcpSpeechClient {
  streamingRecognize(config?: unknown): GcpRecognizeStream;
}

interface GcpRecognizeStream {
  write(chunk: unknown): void;
  end(): void;
  on(event: string, cb: (...args: unknown[]) => void): void;
  destroy(): void;
}

// ── Provider ────────────────────────────────────────────────────────

export class GcpSttProvider implements SttProvider {
  private client: GcpSpeechClient;
  private keyFilePath: string | undefined;

  constructor(keyFilePath?: string) {
    this.keyFilePath = keyFilePath;
    // Client created lazily to avoid import at module level
    this.client = null as unknown as GcpSpeechClient;
  }

  /** Must call before createStream — loads the GCP SDK dynamically */
  async init(): Promise<void> {
    try {
      const speech = await import("@google-cloud/speech");
      const SpeechClient = speech.default?.SpeechClient ?? speech.SpeechClient;
      const opts: Record<string, string> = {};
      if (this.keyFilePath) opts.keyFilename = this.keyFilePath;
      this.client = new SpeechClient(opts);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      throw new Error(`Failed to load @google-cloud/speech: ${msg}. Install it: npm install @google-cloud/speech`);
    }
  }

  createStream(config: SttStreamConfig): SttStream {
    if (!this.client) throw new Error("GcpSttProvider not initialized — call init() first");
    return new GcpSttStream(this.client, config);
  }
}

// ── Stream with auto-restart ────────────────────────────────────────

const STREAM_LIMIT_MS = 290_000; // Restart before 305s limit (15s buffer)

class GcpSttStream extends EventEmitter implements SttStream {
  private client: GcpSpeechClient;
  private config: SttStreamConfig;
  private stream: GcpRecognizeStream | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private ended = false;

  constructor(client: GcpSpeechClient, config: SttStreamConfig) {
    super();
    this.client = client;
    this.config = config;
    this.startStream();
  }

  private startStream(): void {
    // v7 API: pass config as arg (SDK sends it as initial streaming_config).
    // Then write raw Buffers — SDK wraps them as audio_content internally.
    // Do NOT write {audioContent: buf} — that double-wraps and causes
    // "Malordered Data" error.
    this.stream = this.client.streamingRecognize({
      config: {
        encoding: this.config.encoding,
        sampleRateHertz: this.config.sampleRate,
        languageCode: this.config.languageCode,
        enableAutomaticPunctuation: true,
      },
      interimResults: this.config.interimResults,
    });

    this.stream.on("data", (data: unknown) => {
      const d = data as { results?: Array<{ alternatives?: Array<{ transcript?: string }>; isFinal?: boolean }> };
      const result = d.results?.[0];
      if (result?.alternatives?.[0]?.transcript) {
        this.emit("transcript", result.alternatives[0].transcript, result.isFinal ?? false);
      }
    });

    this.stream.on("error", (err: unknown) => {
      // Ignore CANCELLED errors during restart
      const e = err as { code?: number; message?: string };
      if (e.code === 1 || e.message?.includes("CANCELLED")) return;
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    });

    this.stream.on("end", () => {
      // Stream ended naturally (timeout or server close)
    });

    // Schedule auto-restart before 305s limit
    this.restartTimer = setTimeout(() => {
      if (!this.ended) this.restart();
    }, STREAM_LIMIT_MS);
  }

  write(audio: Buffer): void {
    if (this.ended || !this.stream) return;
    // v7: write raw Buffer — SDK wraps as audio_content in protobuf
    this.stream.write(audio);
  }

  end(): void {
    this.ended = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stream) {
      this.stream.end();
      this.stream = null;
    }
  }

  restart(): SttStream {
    // Close old stream
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.stream) {
      this.stream.end();
      this.stream = null;
    }

    if (!this.ended) {
      this.startStream();
    }

    return this;
  }
}

// Re-export for testing
export { GcpSttStream, STREAM_LIMIT_MS };
