// Shim declarations for optional GCP dependencies.
// These are dynamically imported at runtime — not needed at build time.
declare module "@google-cloud/speech" {
  export class SpeechClient {
    constructor(opts?: Record<string, string>);
    streamingRecognize(config?: unknown): import("node:stream").Duplex;
  }
}

declare module "@google-cloud/text-to-speech" {
  export class TextToSpeechClient {
    constructor(opts?: Record<string, string>);
    synthesizeSpeech(request: unknown): Promise<[{ audioContent: Buffer | Uint8Array | string }]>;
  }
}
