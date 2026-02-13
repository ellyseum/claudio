import * as pty from "node-pty";
import { EventEmitter } from "node:events";

export interface ClaudeIOOptions {
  /** Arguments to pass to claude CLI */
  args?: string[];
  /** Working directory for the claude session */
  cwd?: string;
  /** Environment variables (merged with process.env, or used as-is in clean mode) */
  env?: Record<string, string>;
  /** Shell to use (default: claude) */
  command?: string;
  /** If true, don't inherit process.env — only use the provided env vars */
  clean?: boolean;
}

export interface ClaudeIO extends EventEmitter {
  on(event: "data", listener: (data: string) => void): this;
  on(event: "exit", listener: (code: number, signal: number) => void): this;
  on(event: "ready", listener: () => void): this;
  emit(event: "data", data: string): boolean;
  emit(event: "exit", code: number, signal: number): boolean;
  emit(event: "ready"): boolean;
}

export class ClaudeIO extends EventEmitter {
  private ptyProcess: pty.IPty | null = null;
  private _exited = false;

  constructor(private options: ClaudeIOOptions = {}) {
    super();
  }

  /** Spawn claude CLI over a PTY and wire up I/O */
  spawn(): void {
    const command = this.options.command ?? "claude";
    const args = this.options.args ?? [];
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;

    const env = this.options.clean
      ? { ...(this.options.env ?? {}) }
      : { ...process.env, ...this.options.env };

    this.ptyProcess = pty.spawn(command, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd: this.options.cwd || process.cwd(),
      env: env as Record<string, string>,
    });

    // PTY output → emit for hook processing
    this.ptyProcess.onData((data: string) => {
      this.emit("data", data);
    });

    // PTY exit
    this.ptyProcess.onExit(({ exitCode, signal }) => {
      this._exited = true;
      this.emit("exit", exitCode ?? 0, signal ?? 0);
    });

    this.emit("ready");
  }

  /** Write data to the PTY (stdin injection) */
  write(data: string): void {
    if (this.ptyProcess && !this._exited) {
      this.ptyProcess.write(data);
    }
  }

  /** Resize the PTY to match terminal dimensions */
  resize(cols: number, rows: number): void {
    if (this.ptyProcess && !this._exited) {
      this.ptyProcess.resize(cols, rows);
    }
  }

  /** Kill the PTY process */
  kill(signal?: string): void {
    if (this.ptyProcess && !this._exited) {
      this.ptyProcess.kill(signal);
    }
  }

  /** Whether the process has exited */
  get exited(): boolean {
    return this._exited;
  }

  /** The underlying PTY process PID */
  get pid(): number | undefined {
    return this.ptyProcess?.pid;
  }
}
