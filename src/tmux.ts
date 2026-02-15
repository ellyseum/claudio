/**
 * Status overlay — renders a compact status badge in the top-right corner
 * of the terminal using ANSI cursor save/restore. No tmux panes, no files.
 *
 * Row 1: persistent status (profile, ralph state, resume ID)
 * Row 2: transient toasts (auto-clear after duration)
 *
 * Atomic write: save cursor → move to corner → write text → restore cursor.
 * Claude's output continues uninterrupted.
 *
 * Scroll awareness: if the user is scrolled up (tmux copy-mode), writes are
 * suppressed to avoid overwriting scrollback or snapping the viewport.
 */

import { execFile } from "node:child_process";

// ── Scroll detection ──────────────────────────────────────────────

let _scrolledUp = false;
let _lastCheck = 0;
const CHECK_INTERVAL = 500; // ms between tmux queries

/**
 * Non-blocking check: is the user scrolled up?
 *
 * Uses tmux `pane_in_mode` (1 = copy/scroll mode, 0 = normal).
 * Result is async — fires a check and returns the cached value.
 * ~500ms lag on scroll state transitions, which is fine for UX.
 *
 * Non-tmux terminals: always returns false (no detection available).
 */
function isScrolledUp(): boolean {
  const now = Date.now();
  if (now - _lastCheck < CHECK_INTERVAL) return _scrolledUp;
  _lastCheck = now;

  if (!process.env.TMUX) return false;

  execFile(
    "tmux",
    ["display-message", "-p", "#{pane_in_mode}"],
    { timeout: 200 },
    (err, stdout) => {
      _scrolledUp = !err && stdout.trim() === "1";
    },
  );

  return _scrolledUp;
}

export interface StatusInfo {
  ralphActive: boolean;
  iteration: number;
  maxIterations: number;
  profile: string;
  resumeId?: string;
  /** Compact session state string from session-parser (e.g. "bypass · 4f +4 -3 · 7.2k tok") */
  session?: string;
}

export interface ToastEvent {
  message: string;
  durationMs?: number; // default 3000
}

/** Render compact status text */
function formatStatus(info: StatusInfo): string {
  const { ralphActive, iteration, maxIterations, profile, resumeId } = info;
  const ralph = ralphActive ? `\x1b[32mON ${iteration}/${maxIterations}\x1b[0m` : `\x1b[2mOFF\x1b[0m`;
  const resume = resumeId ? `\x1b[2m ${resumeId.slice(0, 8)}\x1b[0m` : "";
  const sess = info.session ? `\x1b[2m ${info.session}\x1b[0m` : "";
  return `\x1b[2m[\x1b[0m${ralph}\x1b[2m] ${profile}${resume}${sess}\x1b[0m`;
}

/** Visible character count (strip ANSI for column math) */
function visibleLength(s: string): number {
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\x1b[()][A-Z0-9]/g, "").replace(/\x1b[=>7-8]/g, "").length;
}

/** Write text to a specific row, right-aligned. Suppressed when scrolled up or non-TTY. */
function writeToRow(row: number, text: string): void {
  if (!process.stdout.isTTY) return;
  if (isScrolledUp()) return;
  const cols = process.stdout.columns || 80;
  const len = visibleLength(text);
  const col = Math.max(1, cols - len);
  process.stdout.write(`\x1b7\x1b[${row};${col}H\x1b[K${text}\x1b8`);
}

/**
 * Write a status badge to row 1 (top-right corner).
 * Uses DEC save/restore cursor — Claude never knows we were there.
 */
export function writeStatusOverlay(info: StatusInfo): void {
  writeToRow(1, formatStatus(info));
}

/**
 * Render a toast message on row 2 (below status), auto-clears after durationMs.
 * Message is rendered as-is — caller controls colors.
 * Returns a clear function if you want to dismiss early.
 */
export function showToast(event: ToastEvent): () => void {
  const durationMs = event.durationMs ?? 3000;

  writeToRow(2, event.message);

  // Auto-clear
  let timeout: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    writeToRow(2, "");
    timeout = null;
  }, durationMs);

  // Return early-dismiss function
  return () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
      writeToRow(2, "");
    }
  };
}
