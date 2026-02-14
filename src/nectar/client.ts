/**
 * Nectar Client — full, unredacted audit trail for compliance and replay.
 *
 * Unlike the operational audit logger (AuditLogger), Nectar records EVERYTHING:
 *   - Full prompt text (no truncation)
 *   - Full tool arguments and results (no sanitization)
 *   - File change diffs (from FUSE workspace)
 *   - Network events (from eBPF capture)
 *   - Process spawns
 *   - ACP claim blocks
 *
 * Each LLM turn gets a trace_id (UUID) that propagates through all events
 * in that turn — prompt, tool calls, responses — for correlation.
 *
 * Writes to ~/.honeyb/projects/<slug>/audit/<date>.jsonl
 * Fire-and-forget: appendFileSync, errors swallowed.
 */

import { appendFileSync, mkdirSync, readdirSync, unlinkSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

// ── Types ────────────────────────────────────────────────────────────

export type NectarEventType =
  | "audit.prompt"
  | "audit.response"
  | "audit.tool_args"
  | "audit.tool_result"
  | "audit.file_change"
  | "audit.network"
  | "audit.process"
  | "audit.claim_blocked";

export interface NectarEvent {
  /** ISO timestamp */
  ts: string;
  /** Session identifier */
  session: string;
  /** Trace ID — UUID per LLM turn, propagated through all events in that turn */
  trace_id: string;
  /** Event type */
  type: NectarEventType;
  /** Event-specific payload */
  data: Record<string, unknown>;
}

// ── NectarClient ─────────────────────────────────────────────────────

export class NectarClient {
  private dir: string;
  private currentFile: string | null = null;
  private currentDate: string | null = null;
  private _traceId: string;
  private _session = "main";

  /** Max age for audit files in days (0 = no rotation) */
  private maxAgeDays: number;

  constructor(auditDir?: string, maxAgeDays = 30) {
    this.dir = auditDir ?? this.defaultDir();
    this.maxAgeDays = maxAgeDays;
    this._traceId = randomUUID();
    mkdirSync(this.dir, { recursive: true });
    this.rotate();
  }

  get session(): string { return this._session; }
  set session(id: string) { this._session = id; }

  get traceId(): string { return this._traceId; }

  /** Start a new trace (call at the beginning of each LLM turn) */
  newTrace(): string {
    this._traceId = randomUUID();
    return this._traceId;
  }

  /** Record the full prompt text submitted to Claude */
  recordPrompt(text: string, meta?: Record<string, unknown>): void {
    this.write({
      type: "audit.prompt",
      data: { text, ...meta },
    });
  }

  /** Record Claude's response text */
  recordResponse(text: string, meta?: Record<string, unknown>): void {
    this.write({
      type: "audit.response",
      data: { text, ...meta },
    });
  }

  /** Record full tool arguments (no truncation, no sanitization) */
  recordToolArgs(tool: string, args: Record<string, unknown>): void {
    this.write({
      type: "audit.tool_args",
      data: { tool, args },
    });
  }

  /** Record full tool result */
  recordToolResult(tool: string, result: unknown): void {
    this.write({
      type: "audit.tool_result",
      data: { tool, result },
    });
  }

  /** Record a file change event (from FUSE workspace) */
  recordFileChange(change: {
    path: string;
    action: "added" | "modified" | "deleted";
    diff?: string;
  }): void {
    this.write({
      type: "audit.file_change",
      data: change,
    });
  }

  /** Record a network event (from eBPF capture) */
  recordNetwork(event: Record<string, unknown>): void {
    this.write({
      type: "audit.network",
      data: event,
    });
  }

  /** Record a process event */
  recordProcess(event: {
    pid: number;
    comm: string;
    action: "spawn" | "exit";
    exitCode?: number;
  }): void {
    this.write({
      type: "audit.process",
      data: event,
    });
  }

  /** Record an ACP claim block (agent tried to write unclaimed file) */
  recordClaimBlocked(event: {
    path: string;
    agentId: string;
    claimHolder?: string;
  }): void {
    this.write({
      type: "audit.claim_blocked",
      data: event,
    });
  }

  /** Get the audit directory path */
  getDir(): string {
    return this.dir;
  }

  // ── Internal ─────────────────────────────────────────────────────

  private write(partial: { type: NectarEventType; data: Record<string, unknown> }): void {
    const event: NectarEvent = {
      ts: new Date().toISOString(),
      session: this._session,
      trace_id: this._traceId,
      type: partial.type,
      data: partial.data,
    };

    try {
      const file = this.getFile();
      appendFileSync(file, JSON.stringify(event) + "\n");
    } catch {
      // Fire-and-forget: audit failures must never break the host
    }
  }

  private getFile(): string {
    const today = new Date().toISOString().slice(0, 10);
    if (this.currentDate !== today || !this.currentFile) {
      this.currentDate = today;
      this.currentFile = join(this.dir, `${today}.jsonl`);
    }
    return this.currentFile;
  }

  private defaultDir(): string {
    // Derive project slug from cwd
    const cwd = process.cwd();
    const slug = basename(cwd).replace(/[^a-zA-Z0-9_-]/g, "_");
    return join(homedir(), ".honeyb", "projects", slug, "audit");
  }

  /** Remove audit files older than maxAgeDays */
  private rotate(): void {
    if (this.maxAgeDays <= 0) return;
    const cutoff = Date.now() - this.maxAgeDays * 86400_000;

    try {
      const files = readdirSync(this.dir).filter(f => f.endsWith(".jsonl"));
      for (const f of files) {
        const full = join(this.dir, f);
        try {
          const stat = statSync(full);
          if (stat.mtimeMs < cutoff) {
            unlinkSync(full);
          }
        } catch {
          // Skip files we can't stat
        }
      }
    } catch {
      // Dir may not exist yet
    }
  }
}
