export interface Hook {
  /** Unique name for this hook */
  name: string;
  /** Regex pattern to match against PTY output */
  pattern: RegExp;
  /** Handler called when pattern matches. Receives the match and a write function for stdin injection. */
  handler: (match: RegExpMatchArray, write: (data: string) => void) => void | Promise<void>;
  /** If true, suppress the matched output from reaching stdout (default: false) */
  suppress?: boolean;
  /** If true, only fire once then auto-remove (default: false) */
  once?: boolean;
}

export interface HookConfig {
  hooks: Hook[];
}

export class HookEngine {
  private hooks: Hook[] = [];
  private buffer = "";
  private readonly MAX_BUFFER = 8192;

  /** Register a hook */
  add(hook: Hook): void {
    this.hooks.push(hook);
  }

  /** Remove a hook by name */
  remove(name: string): void {
    this.hooks = this.hooks.filter((h) => h.name !== name);
  }

  /** List registered hook names */
  list(): string[] {
    return this.hooks.map((h) => h.name);
  }

  /**
   * Process a chunk of PTY output through all registered hooks.
   * Returns the data that should be forwarded to stdout (after suppressions).
   */
  async process(
    data: string,
    write: (data: string) => void
  ): Promise<string> {
    // Append to rolling buffer for multi-chunk pattern matching
    this.buffer += data;
    if (this.buffer.length > this.MAX_BUFFER) {
      this.buffer = this.buffer.slice(-this.MAX_BUFFER);
    }

    let output = data;
    const toRemove: string[] = [];
    let matched = false;

    // Check ALL hooks against the current buffer before resetting.
    // Previous bug: buffer was cleared after first match, hiding subsequent matches.
    for (const hook of this.hooks) {
      const match = this.buffer.match(hook.pattern);
      if (match) {
        matched = true;
        await hook.handler(match, write);

        if (hook.suppress) {
          output = output.replace(hook.pattern, "");
        }

        if (hook.once) {
          toRemove.push(hook.name);
        }
      }
    }

    // Reset buffer AFTER all hooks have checked — prevents multi-match miss
    if (matched) {
      this.buffer = "";
    }

    // Clean up one-shot hooks
    for (const name of toRemove) {
      this.remove(name);
    }

    return output;
  }

  /** Clear the rolling buffer */
  clearBuffer(): void {
    this.buffer = "";
  }
}
