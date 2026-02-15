/**
 * Conversation Manager — the brain of voice calls.
 *
 * State machine:
 *   IDLE → LISTENING → (STT final transcript) → PROCESSING
 *   PROCESSING → (Claude response) → SPEAKING
 *   SPEAKING → (TTS done) → LISTENING
 *   SPEAKING → (barge-in: new speech detected) → LISTENING
 *
 * Integrates STT transcripts, Claude chat, and TTS playback.
 * Saves call transcripts to ~/.claudio/call-logs/.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { EventBus } from "../event-bus.js";
import type { TtsProvider, ConversationState, CallSession, TranscriptEntry } from "./types.js";
import type { MediaHandler } from "./media-handler.js";

export interface ConversationConfig {
  bus: EventBus;
  ttsProvider: TtsProvider;
  /** Silence timeout in ms before prompting (default: 30000) */
  silenceTimeoutMs?: number;
  /** TTS voice name */
  voice?: string;
}

export class ConversationManager {
  private bus: EventBus;
  private ttsProvider: TtsProvider;
  private mediaHandler: MediaHandler | null = null;
  private _state: ConversationState = "idle";
  private session: CallSession | null = null;
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private silenceTimeoutMs: number;
  private voice: string | undefined;
  private logDir: string;
  private busCleanups: Array<() => void> = [];
  private pendingSpeech = "";

  constructor(config: ConversationConfig) {
    this.bus = config.bus;
    this.ttsProvider = config.ttsProvider;
    this.silenceTimeoutMs = config.silenceTimeoutMs ?? 30_000;
    this.voice = config.voice;
    this.logDir = path.join(homedir(), ".claudio", "call-logs");
    mkdirSync(this.logDir, { recursive: true });
  }

  get state(): ConversationState {
    return this._state;
  }

  get callSession(): CallSession | null {
    return this.session;
  }

  /** Start managing a call — wire up bus events */
  start(mediaHandler: MediaHandler, session: CallSession): void {
    this.mediaHandler = mediaHandler;
    this.session = session;
    this._state = "listening";

    // Listen for STT transcripts
    const onTranscript = (data?: unknown) => {
      const d = data as { text: string; isFinal: boolean } | undefined;
      if (!d) return;
      this.handleTranscript(d.text, d.isFinal);
    };
    this.bus.on("voice.transcript", onTranscript);
    this.busCleanups.push(() => this.bus.off("voice.transcript", onTranscript));

    // Listen for call end
    const onEnded = () => this.handleCallEnded();
    this.bus.on("voice.ended", onEnded);
    this.busCleanups.push(() => this.bus.off("voice.ended", onEnded));

    // Listen for Claude session responses
    const sessionId = session.fromSession;
    const onSessionMessage = (data?: unknown) => {
      const d = data as { text?: string } | undefined;
      if (!d?.text) return;
      console.error(`[voice] got response event (state=${this._state}): ${d.text.slice(0, 80)}...`);
      if (this._state === "processing") {
        this.handleClaudeResponse(d.text);
      }
    };
    this.bus.on(`voice.response.${sessionId}`, onSessionMessage);
    this.busCleanups.push(() => this.bus.off(`voice.response.${sessionId}`, onSessionMessage));

    this.resetSilenceTimer();
    this.bus.emit("voice.state", { state: this._state, callSid: session.callSid });
  }

  /** Stop the conversation (call ended or manual hangup) */
  stop(): void {
    this.clearSilenceTimer();
    for (const cleanup of this.busCleanups) cleanup();
    this.busCleanups = [];
    this._state = "idle";
    this.mediaHandler = null;
    this.session = null;
    this.pendingSpeech = "";
  }

  /** Handle STT transcript from media handler */
  private handleTranscript(text: string, isFinal: boolean): void {
    if (!this.session) return;

    console.error(`[voice:conv] handleTranscript (state=${this._state}, final=${isFinal}): "${text}"`);

    // Barge-in: if we're speaking and human starts talking, interrupt
    if (this._state === "speaking") {
      console.error("[voice:conv] barge-in — clearing audio, back to listening");
      this.mediaHandler?.clearAudio();
      this._state = "listening";
      this.bus.emit("voice.state", { state: "listening", callSid: this.session.callSid });
      this.pendingSpeech = "";
    }

    this.resetSilenceTimer();

    if (isFinal && text.trim()) {
      // Accumulate final transcripts — there may be multiple before a pause
      this.pendingSpeech += (this.pendingSpeech ? " " : "") + text.trim();
      console.error(`[voice:conv] accumulated: "${this.pendingSpeech}" — debouncing 1s`);

      // Send to Claude after a short debounce (user may still be speaking in phrases)
      this.debounceSend();
    }
  }

  private sendDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private debounceSend(): void {
    if (this.sendDebounceTimer) clearTimeout(this.sendDebounceTimer);
    this.sendDebounceTimer = setTimeout(() => {
      this.sendDebounceTimer = null;
      if (this.pendingSpeech && this._state === "listening") {
        this.sendToClaude(this.pendingSpeech);
        this.pendingSpeech = "";
      }
    }, 1000); // 1s debounce — wait for natural pause
  }

  /** Send human transcript to Claude via cross-session chat */
  private sendToClaude(text: string): void {
    if (!this.session) return;

    this._state = "processing";
    this.clearSilenceTimer();
    console.error(`[voice] state → processing, sending to Claude: "${text}"`);
    this.bus.emit("voice.state", { state: "processing", callSid: this.session.callSid });

    // Log transcript
    this.addTranscript("human", text);

    // Send to Claude session via bus (plugin picks this up and routes to chat API)
    this.bus.emit("voice.human.said", {
      text,
      callSid: this.session.callSid,
      fromSession: this.session.fromSession,
    });
  }

  /** Handle Claude's response — synthesize and play */
  private async handleClaudeResponse(text: string): Promise<void> {
    if (!this.session || !this.mediaHandler) return;

    console.error(`[voice:conv] handleClaudeResponse: "${text.slice(0, 80)}..."`);
    this._state = "speaking";
    this.bus.emit("voice.state", { state: "speaking", callSid: this.session.callSid });

    // Log Claude's response
    this.addTranscript("claude", text);

    try {
      const audio = await this.ttsProvider.synthesize(text, { voice: this.voice });
      // Check if we were interrupted during synthesis
      if (this._state !== "speaking") return;

      this.mediaHandler.sendAudio(audio);
      this.mediaHandler.sendMark("tts-done");

      // Wait a moment for audio to play, then switch to listening
      // Twilio buffers audio, so we estimate playback time from buffer size
      const playbackMs = Math.ceil((audio.length / 8000) * 1000); // mulaw = 1 byte per sample
      setTimeout(() => {
        if (this._state === "speaking") {
          this._state = "listening";
          this.resetSilenceTimer();
          this.bus.emit("voice.state", { state: "listening", callSid: this.session?.callSid });
        }
      }, playbackMs);
    } catch (err: unknown) {
      console.error(`[voice] TTS error: ${err instanceof Error ? err.message : "unknown"}`);
      // Fall back to listening
      this._state = "listening";
      this.resetSilenceTimer();
      this.bus.emit("voice.state", { state: "listening", callSid: this.session.callSid });
    }
  }

  /** Send initial greeting when call connects */
  async speakGreeting(text: string): Promise<void> {
    if (!this.session || !this.mediaHandler) return;
    console.error(`[voice:conv] speakGreeting: "${text.slice(0, 80)}..."`);

    this._state = "speaking";
    this.bus.emit("voice.state", { state: "speaking", callSid: this.session.callSid });
    this.addTranscript("claude", text);

    try {
      const audio = await this.ttsProvider.synthesize(text, { voice: this.voice });
      if (this._state !== "speaking") return;

      this.mediaHandler.sendAudio(audio);
      const playbackMs = Math.ceil((audio.length / 8000) * 1000);
      setTimeout(() => {
        if (this._state === "speaking") {
          this._state = "listening";
          this.resetSilenceTimer();
          this.bus.emit("voice.state", { state: "listening", callSid: this.session?.callSid });
        }
      }, playbackMs);
    } catch (err: unknown) {
      console.error(`[voice] greeting TTS error: ${err instanceof Error ? err.message : "unknown"}`);
      this._state = "listening";
      this.resetSilenceTimer();
    }
  }

  private handleCallEnded(): void {
    this.stop();
    this.bus.emit("voice.state", { state: "idle" });
  }

  private resetSilenceTimer(): void {
    this.clearSilenceTimer();
    this.silenceTimer = setTimeout(() => {
      if (this._state === "listening" && this.session) {
        // Prompt the user
        this.speakGreeting("Are you still there?").catch(() => { /* ignore */ });
      }
    }, this.silenceTimeoutMs);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  /** Add a transcript entry and write to log file */
  private addTranscript(role: "human" | "claude", text: string): void {
    if (!this.session) return;

    const entry: TranscriptEntry = { role, text, ts: Date.now() };
    this.session.transcript.push(entry);

    // Append to JSONL log
    const date = new Date().toISOString().split("T")[0];
    const logFile = path.join(this.logDir, `${date}-${this.session.callSid}.jsonl`);
    try {
      appendFileSync(logFile, JSON.stringify(entry) + "\n");
    } catch {
      // Log errors are non-fatal
    }
  }
}
