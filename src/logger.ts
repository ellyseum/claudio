/**
 * Global logger — persists all Claudio operational messages to disk.
 *
 * Log file: ~/.claudio/logs/claudio.log
 * Rotation: 5MB per file, 3 rotated backups (.1, .2, .3)
 * Format: [ISO-timestamp] [LEVEL] [source] message
 *
 * Uses appendFileSync (proven crash-safe pattern from hrLog).
 * v1: initial implementation
 */

import { appendFileSync, mkdirSync, statSync, renameSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR" | "FATAL";

const MAX_SIZE = 5 * 1024 * 1024; // 5MB
const MAX_BACKUPS = 3;

let logPath = "";
let initialized = false;

/** Initialize the logger. Call once from core.ts on startup. */
export function initLogger(): void {
  const logDir = join(homedir(), ".claudio", "logs");
  logPath = join(logDir, "claudio.log");

  try {
    mkdirSync(logDir, { recursive: true });
  } catch {
    // Dir already exists or can't create — log() will silently fail
  }

  rotate();
  initialized = true;
}

/** Append a formatted log line. Sync write = no lost lines on crash. */
export function log(level: LogLevel, source: string, message: string): void {
  if (!initialized) return;
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] [${source}] ${message}\n`;
  try {
    appendFileSync(logPath, line);
  } catch {
    // Can't write — don't crash Claudio over logging
  }
}

/** Close the logger on shutdown. (No-op for sync writes, kept for API symmetry.) */
export function closeLogger(): void {
  initialized = false;
}

/** Rotate if current log exceeds MAX_SIZE. */
function rotate(): void {
  if (!logPath) return;
  try {
    if (!existsSync(logPath)) return;
    const stat = statSync(logPath);
    if (stat.size < MAX_SIZE) return;

    // Shift backups: .3 → deleted (by overwrite), .2 → .3, .1 → .2, current → .1
    for (let i = MAX_BACKUPS - 1; i >= 1; i--) {
      const from = `${logPath}.${i}`;
      const to = `${logPath}.${i + 1}`;
      if (existsSync(from)) {
        renameSync(from, to);
      }
    }
    renameSync(logPath, `${logPath}.1`);
  } catch {
    // Rotation failure is non-fatal
  }
}
