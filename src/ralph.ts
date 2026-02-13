import { watch, type FSWatcher } from "node:fs";

export interface RalphConfig {
  /** Original task description — re-injected after compaction */
  task?: string;
  /** Script queue — prompts sent in order, then falls back to default mode */
  prompts?: string[];
  /** Repeating message to send instead of Tab (e.g. "continue"). Omit for tab-first. */
  continueMsg?: string;
  /** Safety limit — stops after N auto-continues (default: 50) */
  maxIterations?: number;
  /** Seconds of silence before auto-continue fires (default: 3) */
  idleTimeout?: number;
  /** Directory to watch for file changes — enables stale detection */
  watchDir?: string;
  /** Consecutive idle cycles with no file changes before quitting (default: 3) */
  staleLimit?: number;
  /** Milliseconds to wait for Tab response before giving up (default: 500) */
  tabTimeout?: number;
}

/**
 * The Ralph Loop — autonomous auto-continue for Claudio.
 *
 * Default mode: sends Tab to trigger Claude's autosuggestion. If Claude
 * produces a suggestion (output within tabTimeout), sends Enter to accept.
 * If Tab produces no response, Ralph deactivates — nothing to do.
 *
 * If continueMsg is set, sends that text instead of Tab (no exit on silence).
 * Script queue and compaction recovery always send explicit text prompts.
 */
export class RalphLoop {
  active: boolean;
  iteration = 0;
  compactionDetected = false;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: string[];
  private maxIterations: number;
  private idleMs: number;
  private tabTimeoutMs: number;
  private continueMsg: string | undefined;
  private task: string | undefined;
  private write: (data: string) => void;
  private onStatusChange: ((active: boolean) => void) | null = null;
  private onMaxIterations: (() => void) | null = null;
  private onTabEmpty: (() => void) | null = null;

  // Tab response tracking
  private waitingForTab = false;
  private tabTimer: ReturnType<typeof setTimeout> | null = null;

  // File watcher state
  private watcher: FSWatcher | null = null;
  private staleLimit: number;
  private staleCount = 0;
  private fileChangedSinceLastSend = false;

  constructor(config: RalphConfig, write: (data: string) => void) {
    this.active = true;
    this.queue = [...(config.prompts ?? [])];
    this.maxIterations = config.maxIterations ?? 50;
    this.idleMs = (config.idleTimeout ?? 3) * 1000;
    this.tabTimeoutMs = config.tabTimeout ?? 500;
    this.continueMsg = config.continueMsg;
    this.task = config.task;
    this.write = write;
    this.staleLimit = config.staleLimit ?? 3;

    // If a task is given but no explicit queue, the task is the first prompt
    if (config.task && this.queue.length === 0) {
      this.queue.unshift(config.task);
    }

    // Start file watcher if dir provided
    if (config.watchDir) {
      this.startWatch(config.watchDir);
    }
  }

  /** Subscribe to activation/deactivation changes */
  onStatus(cb: (active: boolean) => void): void {
    this.onStatusChange = cb;
  }

  /** Subscribe to max iterations reached */
  onMaxIterationsReached(cb: () => void): void {
    this.onMaxIterations = cb;
  }

  /** Subscribe to tab producing no suggestion (ralph will deactivate) */
  onTabEmptyExit(cb: () => void): void {
    this.onTabEmpty = cb;
  }

  /** Called on every PTY output chunk — resets the idle timer */
  onOutput(data?: string): void {
    if (!this.active) return;

    // If we're waiting for Tab to produce a suggestion, check if this
    // output has real printable content (not just ANSI cursor echo).
    if (this.waitingForTab && data) {
      const printable = data
        .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")  // OSC
        .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")          // CSI
        .replace(/\x1b[()][A-Z0-9]/g, "")                 // charset
        .replace(/\x1b[=>]/g, "")                          // keypad
        .replace(/[\x00-\x1f\x7f]/g, "")                  // control chars
        .trim();

      if (printable.length > 0) {
        // Real suggestion text arrived — accept it
        this.waitingForTab = false;
        if (this.tabTimer) {
          clearTimeout(this.tabTimer);
          this.tabTimer = null;
        }
        setTimeout(() => this.write("\r"), 150);
      }
      // If only ANSI sequences, ignore — still waiting for real content
      return;
    }

    this.resetTimer();
  }

  /** Toggle active state (Ctrl+R) */
  toggle(): void {
    if (this.active) {
      this.deactivate();
    } else {
      this.activate();
    }
  }

  /** Activate with an optional task description */
  activate(task?: string): void {
    if (task) this.task = task;
    this.active = true;
    this.staleCount = 0;
    this.fileChangedSinceLastSend = false;
    this.waitingForTab = false;
    this.resetTimer();
    this.onStatusChange?.(true);
  }

  /** Deactivate — clear timer, stop watcher */
  deactivate(): void {
    this.active = false;
    this.waitingForTab = false;
    this.clearTimer();
    if (this.tabTimer) {
      clearTimeout(this.tabTimer);
      this.tabTimer = null;
    }
    this.stopWatch();
    this.onStatusChange?.(false);
  }

  /** Flag that context compaction occurred — next continue re-injects task */
  flagCompaction(): void {
    this.compactionDetected = true;
  }

  /** Start watching a directory for file changes */
  startWatch(dir: string): void {
    this.stopWatch();
    try {
      this.watcher = watch(dir, { recursive: true }, (_event, filename) => {
        if (filename && (filename.startsWith(".git/") || filename.startsWith(".git\\"))) return;
        this.fileChangedSinceLastSend = true;
        this.staleCount = 0;
      });
      this.watcher.on("error", () => {
        this.stopWatch();
      });
    } catch {
      // fs.watch not supported or dir doesn't exist
    }
  }

  /** Stop the file watcher */
  stopWatch(): void {
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private resetTimer(): void {
    this.clearTimer();
    this.timer = setTimeout(() => this.onIdle(), this.idleMs);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private onIdle(): void {
    if (!this.active) return;

    if (this.iteration >= this.maxIterations) {
      this.deactivate();
      this.onMaxIterations?.();
      return;
    }

    // Stale detection — only when watcher is active and we're past the script queue
    if (this.watcher && this.queue.length === 0) {
      if (this.fileChangedSinceLastSend) {
        this.staleCount = 0;
        this.fileChangedSinceLastSend = false;
      } else {
        this.staleCount++;
        if (this.staleCount >= this.staleLimit) {
          this.deactivate();
          return;
        }
      }
    }

    const explicit = this.getExplicitPrompt();
    if (explicit !== null) {
      // Script queue or compaction recovery — send real text
      this.write(explicit);
      setTimeout(() => this.write("\r"), 150);
    } else {
      // Default: Tab to trigger autosuggestion, wait for response.
      // onOutput() filters by content — only printable text counts as a
      // suggestion, so Tab's own ANSI echo is ignored.
      this.waitingForTab = true;
      this.write("\t");

      // If no printable output comes within tabTimeout, nothing to suggest — exit
      this.tabTimer = setTimeout(() => {
        if (this.waitingForTab) {
          this.waitingForTab = false;
          this.tabTimer = null;
          this.deactivate();
          this.onTabEmpty?.();
        }
      }, this.tabTimeoutMs);
    }
    this.iteration++;
  }

  /** Returns an explicit prompt if one is queued, or null for default (tab) */
  private getExplicitPrompt(): string | null {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }

    if (this.compactionDetected && this.task) {
      this.compactionDetected = false;
      return `Continue the task: ${this.task}`;
    }

    // Repeating message mode — sends continueMsg every cycle instead of tab
    if (this.continueMsg) {
      return this.continueMsg;
    }

    return null;
  }
}
