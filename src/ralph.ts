import { watch, type FSWatcher } from "node:fs";

export interface RalphConfig {
  /** Original task description — re-injected after compaction */
  task?: string;
  /** Script queue — prompts sent in order, then falls back to continueMsg */
  prompts?: string[];
  /** Default continuation message (default: "continue") */
  continueMsg?: string;
  /** Safety limit — stops after N auto-continues (default: 50) */
  maxIterations?: number;
  /** Seconds of silence before auto-continue fires (default: 3) */
  idleTimeout?: number;
  /** Directory to watch for file changes — enables stale detection */
  watchDir?: string;
  /** Consecutive idle cycles with no file changes before quitting (default: 3) */
  staleLimit?: number;
  /** Use Tab+Enter instead of text for default continuations — lets Claude pick its own next step */
  useTab?: boolean;
}

/**
 * The Ralph Loop — autonomous auto-continue for Claudio.
 *
 * Detects when Claude is idle (no PTY output for N seconds) and
 * injects the next prompt. Handles compaction recovery, script queues,
 * file-change staleness detection, and user override (any keystroke cancels).
 */
export class RalphLoop {
  active: boolean;
  iteration = 0;
  compactionDetected = false;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private queue: string[];
  private continueMsg: string;
  private maxIterations: number;
  private idleMs: number;
  private task: string | undefined;
  private write: (data: string) => void;
  private onStatusChange: ((active: boolean) => void) | null = null;
  private useTab: boolean;

  // File watcher state
  private watcher: FSWatcher | null = null;
  private staleLimit: number;
  private staleCount = 0;
  private fileChangedSinceLastSend = false;

  constructor(config: RalphConfig, write: (data: string) => void) {
    this.active = true;
    this.queue = [...(config.prompts ?? [])];
    this.continueMsg = config.continueMsg ?? "continue";
    this.maxIterations = config.maxIterations ?? 50;
    this.idleMs = (config.idleTimeout ?? 3) * 1000;
    this.task = config.task;
    this.write = write;
    this.staleLimit = config.staleLimit ?? 3;
    this.useTab = config.useTab ?? false;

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

  /** Called on every PTY output chunk — resets the idle timer */
  onOutput(): void {
    if (!this.active) return;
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
    this.resetTimer();
    this.onStatusChange?.(true);
  }

  /** Deactivate — clear timer, stop watcher */
  deactivate(): void {
    this.active = false;
    this.clearTimer();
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
        // Ignore dotfiles/git internals — only care about real source changes
        if (filename && (filename.startsWith(".git/") || filename.startsWith(".git\\"))) return;
        this.fileChangedSinceLastSend = true;
        this.staleCount = 0;
      });
      this.watcher.on("error", () => {
        // Watcher failed (permissions, etc.) — degrade gracefully, disable stale detection
        this.stopWatch();
      });
    } catch {
      // fs.watch not supported or dir doesn't exist — continue without watcher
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
      process.stderr.write(`\x1b[33m[ralph] Max iterations (${this.maxIterations}) reached — stopping\x1b[0m\n`);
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
          process.stderr.write(
            `\x1b[33m[ralph] No file changes for ${this.staleCount} cycles — stopping\x1b[0m\n`
          );
          return;
        }
      }
    }

    const explicit = this.getExplicitPrompt();
    if (explicit !== null) {
      // Script queue or compaction recovery — send real text, then Enter after
      // a short delay so Claude's UI renders the text before submission
      this.write(explicit);
      setTimeout(() => this.write("\r"), 150);
    } else if (this.useTab) {
      // Tab+Enter: trigger Claude's autosuggestion and accept it
      this.write("\t");
      setTimeout(() => this.write("\r"), 200);
    } else {
      // Default text continuation — split text and Enter
      this.write(this.continueMsg);
      setTimeout(() => this.write("\r"), 150);
    }
    this.iteration++;
    // Timer resets when Claude starts producing output in response
  }

  /** Returns an explicit prompt if one is queued, or null for default continuation */
  private getExplicitPrompt(): string | null {
    // Script queue takes priority
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }

    // Compaction recovery — re-inject task context
    if (this.compactionDetected && this.task) {
      this.compactionDetected = false;
      return `Continue the task: ${this.task}`;
    }

    return null;
  }
}
