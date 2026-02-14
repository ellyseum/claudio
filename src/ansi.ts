/**
 * Shared ANSI escape sequence stripping.
 *
 * Used by session-parser, ralph, and last plugins. Handles OSC, CSI,
 * charset, keypad, and control character sequences. Keeps \n, \r, \t.
 */

/** Strip all ANSI escape sequences and non-printable control characters. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")   // OSC sequences
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")           // CSI sequences
    .replace(/\x1b[()][A-Z0-9]/g, "")                  // charset sequences
    .replace(/\x1b[=>]/g, "")                           // keypad mode
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "") // control chars (keep \n \r \t)
    .trim();
}

/**
 * Strip ANSI and ALL control characters (including \n, \r, \t).
 * Used when checking for "printable content only" (e.g. Tab response detection).
 */
export function stripAnsiAll(s: string): string {
  return s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
    .replace(/\x1b[()][A-Z0-9]/g, "")
    .replace(/\x1b[=>]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
}
