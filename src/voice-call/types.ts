/**
 * Voice Call types — pluggable provider interfaces and call state.
 *
 * All provider interfaces are designed for easy swap from GCP
 * to Deepgram/ElevenLabs/OpenAI Realtime later.
 */

// ── STT (Speech-to-Text) ───────────────────────────────────────────

export interface SttProvider {
  createStream(config: SttStreamConfig): SttStream;
}

export interface SttStream {
  /** Write raw audio data (mulaw 8kHz expected) */
  write(audio: Buffer): void;
  on(event: "transcript", cb: (text: string, isFinal: boolean) => void): void;
  on(event: "error", cb: (err: Error) => void): void;
  /** End the stream gracefully */
  end(): void;
  /** Restart for streaming time limits (e.g., GCP 305s) */
  restart(): SttStream;
}

export interface SttStreamConfig {
  encoding: "MULAW";
  sampleRate: 8000;
  languageCode: string;
  interimResults: boolean;
}

// ── TTS (Text-to-Speech) ───────────────────────────────────────────

export interface TtsProvider {
  /** Synthesize text to mulaw 8kHz audio buffer */
  synthesize(text: string, config?: TtsConfig): Promise<Buffer>;
}

export interface TtsConfig {
  voice?: string;
  speakingRate?: number;
}

// ── Call State ──────────────────────────────────────────────────────

export type CallState =
  | "initiating"
  | "ringing"
  | "connected"
  | "conversation"
  | "ended"
  | "error";

export interface CallSession {
  callSid: string;
  streamSid: string | null;
  state: CallState;
  /** Which Claude session initiated the call */
  fromSession: string;
  to: string;
  startedAt: number;
  transcript: TranscriptEntry[];
}

export interface TranscriptEntry {
  role: "human" | "claude";
  text: string;
  ts: number;
}

// ── Conversation State Machine ─────────────────────────────────────

export type ConversationState = "listening" | "processing" | "speaking" | "idle";

// ── Media Handler ──────────────────────────────────────────────────

/** Twilio Media Streams message types */
export type TwilioMediaMessage =
  | { event: "connected"; protocol: string; version: string }
  | { event: "start"; start: { streamSid: string; callSid: string; accountSid: string; tracks: string[]; mediaFormat: { encoding: string; sampleRate: number; channels: number } } }
  | { event: "media"; media: { track: string; chunk: string; timestamp: string; payload: string } }
  | { event: "stop"; stop: { accountSid: string; callSid: string } };

/** Outbound media message to Twilio */
export interface TwilioOutboundMedia {
  event: "media";
  streamSid: string;
  media: { payload: string };
}

export interface TwilioMark {
  event: "mark";
  streamSid: string;
  mark: { name: string };
}
