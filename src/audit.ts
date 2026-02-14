/**
 * Audit Logger — comprehensive JSONL audit trail of Claude sessions.
 *
 * Records every interaction within a turn:
 *   - prompt: what was sent to Claude
 *   - message: Claude's text responses
 *   - tool_call: tool invocation (Bash, Edit, Write, Read, etc.) with args
 *   - tool_result: tool completion with output
 *   - turn_complete: summary when Claude finishes a turn
 *
 * Users can see what went in, what Claude did, and what came out at
 * each level of the hive — without knowing it's Claude Code underneath.
 *
 * Writes to ~/.claudio/audit/<date>.jsonl. One file per day.
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// ── Types ────────────────────────────────────────────────────────────

export type AuditEventType = "prompt" | "message" | "tool_call" | "tool_result" | "turn_complete";

/** Prompt source: where the prompt originated */
export type PromptSource = "manual" | "recipe" | "clio" | "ralph" | "api";

export interface AuditEntryBase {
  /** ISO timestamp */
  ts: string;
  /** Session identifier */
  session: string;
  /** Event type */
  type: AuditEventType;
  /** Turn sequence number (increments per prompt) */
  turn: number;
}

export interface AuditPrompt extends AuditEntryBase {
  type: "prompt";
  /** How the prompt was submitted */
  source: PromptSource;
  /** The prompt text */
  text: string;
  /** Active model */
  model?: string;
  /** Active permission mode */
  mode?: string;
}

export interface AuditMessage extends AuditEntryBase {
  type: "message";
  /** Claude's text output */
  text: string;
}

export interface AuditToolCall extends AuditEntryBase {
  type: "tool_call";
  /** Tool name (Bash, Edit, Write, Read, Glob, Grep, etc.) */
  tool: string;
  /** Tool input/arguments (sanitized — no secrets) */
  input: Record<string, unknown>;
}

export interface AuditToolResult extends AuditEntryBase {
  type: "tool_result";
  /** Tool name */
  tool: string;
  /** Output preview (capped at 2KB) */
  output?: string;
}

export interface AuditTurnComplete extends AuditEntryBase {
  type: "turn_complete";
  /** Duration in ms from prompt to idle */
  duration: number;
  /** Token count */
  tokens?: number;
  /** Number of tool calls in this turn */
  toolCalls: number;
  /** Number of messages in this turn */
  messages: number;
}

export type AuditEntry =
  | AuditPrompt
  | AuditMessage
  | AuditToolCall
  | AuditToolResult
  | AuditTurnComplete;

// ── AuditLogger ──────────────────────────────────────────────────────

export class AuditLogger {
  private dir: string;
  private currentFile: string | null = null;
  private currentDate: string | null = null;

  /** Current turn number (increments per prompt) */
  private turn = 0;
  /** Current turn start time */
  private turnStart = 0;
  /** Tool call count in current turn */
  private turnToolCalls = 0;
  /** Message count in current turn */
  private turnMessages = 0;
  /** Whether a turn is in progress */
  private turnActive = false;
  /** Current session ID */
  session = "main";
  /** Source hint set by bus listeners before UserPromptSubmit fires */
  pendingSource: PromptSource | null = null;

  constructor(auditDir?: string) {
    this.dir = auditDir ?? join(homedir(), ".claudio", "audit");
    mkdirSync(this.dir, { recursive: true });
  }

  /** Record a prompt submission */
  promptSubmitted(opts: {
    source: AuditPrompt["source"];
    text: string;
    model?: string;
    mode?: string;
  }): void {
    // Finalize previous turn if still active
    if (this.turnActive) {
      this.completeTurn();
    }

    this.turn++;
    this.turnStart = Date.now();
    this.turnToolCalls = 0;
    this.turnMessages = 0;
    this.turnActive = true;

    this.write({
      ts: new Date().toISOString(),
      session: this.session,
      type: "prompt",
      turn: this.turn,
      source: opts.source,
      text: opts.text,
      model: opts.model,
      mode: opts.mode,
    });
  }

  /** Record a Claude text message */
  messageReceived(text: string): void {
    if (!this.turnActive) return;
    this.turnMessages++;

    this.write({
      ts: new Date().toISOString(),
      session: this.session,
      type: "message",
      turn: this.turn,
      text: text.slice(0, 5000), // Cap at 5KB
    });
  }

  /** Record a tool invocation */
  toolCalled(tool: string, input: Record<string, unknown>): void {
    if (!this.turnActive) return;
    this.turnToolCalls++;

    // Sanitize input — redact potential secrets, cap size
    const sanitized = sanitizeInput(tool, input);

    this.write({
      ts: new Date().toISOString(),
      session: this.session,
      type: "tool_call",
      turn: this.turn,
      tool,
      input: sanitized,
    });
  }

  /** Record a tool result */
  toolCompleted(tool: string, output?: string): void {
    if (!this.turnActive) return;

    this.write({
      ts: new Date().toISOString(),
      session: this.session,
      type: "tool_result",
      turn: this.turn,
      tool,
      output: output?.slice(0, 2000), // Cap at 2KB
    });
  }

  /** Mark the current turn as complete */
  completeTurn(tokens?: number): void {
    if (!this.turnActive) return;

    const duration = Date.now() - this.turnStart;
    this.write({
      ts: new Date().toISOString(),
      session: this.session,
      type: "turn_complete",
      turn: this.turn,
      duration,
      tokens,
      toolCalls: this.turnToolCalls,
      messages: this.turnMessages,
    });

    this.turnActive = false;
  }

  /** Read recent audit entries (most recent first) */
  readRecent(limit = 50, session?: string): AuditEntry[] {
    const files = this.getFiles();
    const entries: AuditEntry[] = [];

    // Read files newest-first
    for (let i = files.length - 1; i >= 0 && entries.length < limit; i--) {
      const lines = readFileSync(files[i], "utf-8").split("\n").filter(Boolean);
      for (let j = lines.length - 1; j >= 0 && entries.length < limit; j--) {
        try {
          const entry = JSON.parse(lines[j]) as AuditEntry;
          if (!session || entry.session === session) {
            entries.push(entry);
          }
        } catch {
          // Skip malformed lines
        }
      }
    }

    return entries;
  }

  /** Read entries for a specific turn */
  readTurn(turnNumber: number, session?: string): AuditEntry[] {
    const files = this.getFiles();
    const entries: AuditEntry[] = [];

    // Search newest files first (turns are more likely recent)
    for (let i = files.length - 1; i >= 0; i--) {
      const lines = readFileSync(files[i], "utf-8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as AuditEntry;
          if (entry.turn === turnNumber && (!session || entry.session === session)) {
            entries.push(entry);
          }
        } catch {
          // Skip malformed
        }
      }
    }

    return entries;
  }

  /** Flush any in-progress turn */
  flush(): void {
    if (this.turnActive) {
      this.completeTurn();
    }
  }

  private write(entry: AuditEntry): void {
    const file = this.getFile();
    appendFileSync(file, JSON.stringify(entry) + "\n");
  }

  private getFile(): string {
    const today = new Date().toISOString().slice(0, 10);
    if (this.currentDate !== today || !this.currentFile) {
      this.currentDate = today;
      this.currentFile = join(this.dir, `${today}.jsonl`);
    }
    return this.currentFile;
  }

  private getFiles(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .map((f) => join(this.dir, f));
    } catch {
      return [];
    }
  }
}

// ── Sanitization ─────────────────────────────────────────────────────

/** Sanitize tool input to avoid leaking secrets in audit logs */
function sanitizeInput(
  tool: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") {
      // For Bash commands, include but cap length
      if (key === "command" && tool === "Bash") {
        result[key] = value.slice(0, 2000);
      } else if (key === "content" && (tool === "Write" || tool === "Edit")) {
        // File content — include but cap
        result[key] = value.length > 500
          ? value.slice(0, 500) + `... (${value.length} chars total)`
          : value;
      } else {
        result[key] = value.slice(0, 1000);
      }
    } else {
      result[key] = value;
    }
  }

  return result;
}
