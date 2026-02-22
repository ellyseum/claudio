/**
 * Unified console — routes all Claudio messages (debug, warnings, errors) to
 * the status overlay as transient toasts. Plugins and core code write here,
 * not to stderr/stdout.
 *
 * Severity levels:
 * - debug: gray, 2s, development only
 * - info: cyan, 2s, general status
 * - warn: yellow, 3s, unexpected but recoverable
 * - error: red, 4s, serious problems
 */

import { showToast } from "./tmux.js";
import { log } from "./logger.js";

export interface ConsoleOptions {
  verbose?: boolean;
}

let options: ConsoleOptions = { verbose: false };

export function setConsoleOptions(opts: ConsoleOptions): void {
  options = opts;
}

function formatMessage(level: string, message: string): string {
  const timestamp = new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return `${timestamp} [${level}] ${message}`;
}

function colorize(level: "debug" | "info" | "warn" | "error", text: string): string {
  const colors = {
    debug: "\x1b[2m",    // dim
    info: "\x1b[36m",    // cyan
    warn: "\x1b[33m",    // yellow
    error: "\x1b[31m",   // red
  };
  return `${colors[level]}${text}\x1b[0m`;
}

export const console = {
  debug(message: string): void {
    if (!options.verbose) return;
    log("DEBUG", "console", message);
    const formatted = formatMessage("debug", message);
    if (process.stdout.isTTY) {
      showToast({ message: colorize("debug", formatted), durationMs: 2000 });
    } else {
      process.stderr.write(formatted + "\n");
    }
  },

  info(message: string): void {
    log("INFO", "console", message);
    const formatted = formatMessage("info", message);
    if (process.stdout.isTTY) {
      showToast({ message: colorize("info", formatted), durationMs: 2000 });
    } else {
      process.stderr.write(formatted + "\n");
    }
  },

  warn(message: string): void {
    log("WARN", "console", message);
    const formatted = formatMessage("warn", message);
    if (process.stdout.isTTY) {
      showToast({ message: colorize("warn", formatted), durationMs: 3000 });
    } else {
      process.stderr.write(formatted + "\n");
    }
  },

  error(message: string): void {
    log("ERROR", "console", message);
    const formatted = formatMessage("error", message);
    if (process.stdout.isTTY) {
      showToast({ message: colorize("error", formatted), durationMs: 4000 });
    } else {
      process.stderr.write(formatted + "\n");
    }
  },
};
