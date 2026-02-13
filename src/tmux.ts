/**
 * Status overlay — renders a compact status badge in the top-right corner
 * of the terminal using ANSI cursor save/restore. No tmux, no panes, no files.
 *
 * Atomic write: save cursor → move to corner → write text → restore cursor.
 * Claude's output continues uninterrupted.
 */

export interface StatusInfo {
  ralphActive: boolean;
  iteration: number;
  maxIterations: number;
  profile: string;
  resumeId?: string;
}

/** Render compact status text (no ANSI — caller wraps with positioning) */
function formatStatus(info: StatusInfo): string {
  const { ralphActive, iteration, maxIterations, profile } = info;
  const ralph = ralphActive ? `\x1b[32mON ${iteration}/${maxIterations}\x1b[0m` : `\x1b[2mOFF\x1b[0m`;
  return `\x1b[2m[\x1b[0m${ralph}\x1b[2m] ${profile}\x1b[0m`;
}

/** Visible character count (strip ANSI for column math) */
function visibleLength(s: string): number {
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").length;
}

/**
 * Write a status badge to the top-right corner of the terminal.
 * Uses DEC save/restore cursor — Claude never knows we were there.
 */
export function writeStatusOverlay(info: StatusInfo): void {
  const cols = process.stdout.columns || 80;
  const text = formatStatus(info);
  const len = visibleLength(text);
  const col = Math.max(1, cols - len);

  // \x1b7 = save cursor, \x1b[1;{col}H = move to row 1, \x1b[K = clear to EOL, \x1b8 = restore
  process.stdout.write(`\x1b7\x1b[1;${col}H\x1b[K${text}\x1b8`);
}
