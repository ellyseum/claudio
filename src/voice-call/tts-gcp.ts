/**
 * GCP Text-to-Speech provider.
 *
 * Requests MULAW @ 8000Hz output directly — no codec conversion needed.
 * Optional dependency — dynamically imported at init.
 */

import type { TtsProvider, TtsConfig } from "./types.js";

// ── Types from GCP SDK (declared locally to avoid hard dep) ─────────

interface GcpTtsClient {
  synthesizeSpeech(request: unknown): Promise<[{ audioContent: Buffer | Uint8Array | string }]>;
}

// ── Provider ────────────────────────────────────────────────────────

export class GcpTtsProvider implements TtsProvider {
  private client: GcpTtsClient;
  private defaultVoice: string;
  private keyFilePath: string | undefined;

  constructor(keyFilePath?: string, defaultVoice = "en-US-Neural2-F") {
    this.keyFilePath = keyFilePath;
    this.defaultVoice = defaultVoice;
    this.client = null as unknown as GcpTtsClient;
  }

  /** Must call before synthesize — loads the GCP SDK dynamically */
  async init(): Promise<void> {
    try {
      const tts = await import("@google-cloud/text-to-speech");
      const TextToSpeechClient = tts.default?.TextToSpeechClient ?? tts.TextToSpeechClient;
      const opts: Record<string, string> = {};
      if (this.keyFilePath) opts.keyFilename = this.keyFilePath;
      this.client = new TextToSpeechClient(opts);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "unknown error";
      throw new Error(`Failed to load @google-cloud/text-to-speech: ${msg}. Install it: npm install @google-cloud/text-to-speech`);
    }
  }

  async synthesize(text: string, config?: TtsConfig): Promise<Buffer> {
    if (!this.client) throw new Error("GcpTtsProvider not initialized — call init() first");

    const voiceName = config?.voice ?? this.defaultVoice;
    // Extract language code from voice name (e.g., "en-US-Neural2-F" → "en-US")
    const langCode = voiceName.split("-").slice(0, 2).join("-");

    const request = {
      input: { text: text.slice(0, 5000) }, // TTS limit
      voice: {
        languageCode: langCode,
        name: voiceName,
      },
      audioConfig: {
        audioEncoding: "MULAW",
        sampleRateHertz: 8000,
        speakingRate: config?.speakingRate ?? 1.0,
      },
    };

    console.error(`[voice:tts] synthesizing: "${text.slice(0, 60)}..." voice=${voiceName}`);
    const [response] = await this.client.synthesizeSpeech(request);
    const content = response.audioContent;
    console.error(`[voice:tts] synthesized: type=${typeof content} len=${content instanceof Buffer ? content.length : content instanceof Uint8Array ? content.length : String(content).length}`);

    if (content instanceof Buffer) return content;
    if (content instanceof Uint8Array) return Buffer.from(content);
    if (typeof content === "string") return Buffer.from(content, "base64");
    throw new Error("Unexpected audioContent type from GCP TTS");
  }
}
