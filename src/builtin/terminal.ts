/**
 * Terminal Mode plugin — Ctrl+L drops into a Claudio REPL.
 *
 * Mutes PTY output and captures stdin via bus gates (io.muted, io.captured).
 * Implements a raw-mode line editor (no readline — stays in raw mode the
 * entire time to avoid conflicts with the existing stdin handler).
 *
 * PTY keeps running while in terminal mode — session-parser still tracks
 * state via onStdout (which fires before the mute gate).
 *
 * The ClaudioTerminal class encapsulates the line editor and command dispatch.
 * Multiple instances can exist (local terminal + web terminals), sharing
 * command history but maintaining independent line editor state.
 */

import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager } from "../session.js";

// ── ANSI helpers ─────────────────────────────────────────────────────

const CSI = "\x1b[";
const CLEAR_SCREEN = `${CSI}2J${CSI}H`;
const ERASE_LINE = `${CSI}2K\r`;
const SHOW_CURSOR = `${CSI}?25h`;
const HIDE_CURSOR = `${CSI}?25l`;
const ALT_SCREEN_ON = `${CSI}?1049h`;   // save main screen, switch to alt
const ALT_SCREEN_OFF = `${CSI}?1049l`;  // restore main screen

const DIM = `${CSI}2m`;
const BOLD = `${CSI}1m`;
const CYAN = `${CSI}36m`;
const YELLOW = `${CSI}33m`;
const GREEN = `${CSI}32m`;
const RED = `${CSI}31m`;
const RESET = `${CSI}0m`;

// ── Shared state ──────────────────────────────────────────────────────

/** Command history shared across all ClaudioTerminal instances */
let sharedHistory: string[] = [];

// ── ClaudioTerminal class ─────────────────────────────────────────────

export interface ClaudioTerminalOptions {
  /** Function to write output (process.stdout.write for local, WS send for web) */
  writeFn: (s: string) => void;
  /** Plugin context for bus/manager access */
  ctx: PluginContext;
  /** Called when user types 'exit', 'quit', Ctrl+L, or Ctrl+D on empty line */
  onExit?: () => void;
  /** Terminal width for header formatting (default: process.stdout.columns || 80) */
  columns?: number;
}

export class ClaudioTerminal {
  private writeFn: (s: string) => void;
  private _ctx: PluginContext;
  private onExitCb: (() => void) | undefined;
  private getColumns: () => number;

  // Per-instance line editor state
  private line = "";
  private cursor = 0;
  private historyIdx = -1;
  private savedLine = "";
  private escBuf = "";

  /** Whether this terminal is accepting keystrokes */
  active = false;

  constructor(options: ClaudioTerminalOptions) {
    this.writeFn = options.writeFn;
    this._ctx = options.ctx;
    this.onExitCb = options.onExit;
    const cols = options.columns;
    this.getColumns = cols != null ? () => cols : () => process.stdout.columns || 80;
  }

  // ── Output ──────────────────────────────────────────────────────────

  write(s: string): void {
    this.writeFn(s);
  }

  // ── Line editor ─────────────────────────────────────────────────────

  drawPrompt(): void {
    this.write(`${ERASE_LINE}${CYAN}claudio>${RESET} ${this.line}${SHOW_CURSOR}`);
    const back = this.line.length - this.cursor;
    if (back > 0) this.write(`${CSI}${back}D`);
  }

  private insertChar(ch: string): void {
    this.line = this.line.slice(0, this.cursor) + ch + this.line.slice(this.cursor);
    this.cursor += ch.length;
    this.drawPrompt();
  }

  private backspace(): void {
    if (this.cursor === 0) return;
    this.line = this.line.slice(0, this.cursor - 1) + this.line.slice(this.cursor);
    this.cursor--;
    this.drawPrompt();
  }

  private deleteChar(): void {
    if (this.cursor >= this.line.length) return;
    this.line = this.line.slice(0, this.cursor) + this.line.slice(this.cursor + 1);
    this.drawPrompt();
  }

  private moveLeft(): void {
    if (this.cursor > 0) { this.cursor--; this.drawPrompt(); }
  }

  private moveRight(): void {
    if (this.cursor < this.line.length) { this.cursor++; this.drawPrompt(); }
  }

  private moveHome(): void {
    this.cursor = 0;
    this.drawPrompt();
  }

  private moveEnd(): void {
    this.cursor = this.line.length;
    this.drawPrompt();
  }

  private killLine(): void {
    this.line = this.line.slice(0, this.cursor);
    this.drawPrompt();
  }

  private clearLine(): void {
    this.line = "";
    this.cursor = 0;
    this.drawPrompt();
  }

  private historyUp(): void {
    if (sharedHistory.length === 0) return;
    if (this.historyIdx === -1) {
      this.savedLine = this.line;
      this.historyIdx = sharedHistory.length - 1;
    } else if (this.historyIdx > 0) {
      this.historyIdx--;
    } else {
      return;
    }
    this.line = sharedHistory[this.historyIdx];
    this.cursor = this.line.length;
    this.drawPrompt();
  }

  private historyDown(): void {
    if (this.historyIdx === -1) return;
    if (this.historyIdx < sharedHistory.length - 1) {
      this.historyIdx++;
      this.line = sharedHistory[this.historyIdx];
    } else {
      this.historyIdx = -1;
      this.line = this.savedLine;
    }
    this.cursor = this.line.length;
    this.drawPrompt();
  }

  private submit(): void {
    const cmd = this.line.trim();
    this.write("\n");
    if (cmd) {
      // Deduplicate consecutive history entries
      if (sharedHistory.length === 0 || sharedHistory[sharedHistory.length - 1] !== cmd) {
        sharedHistory.push(cmd);
        if (sharedHistory.length > 100) sharedHistory.shift();
      }
      this.dispatch(cmd);
    }
    this.line = "";
    this.cursor = 0;
    this.historyIdx = -1;
    this.savedLine = "";
    if (this.active) this.drawPrompt();
  }

  // ── Keystroke handler ───────────────────────────────────────────────

  onKeystroke(data: string): void {
    if (!this.active) return;

    for (let i = 0; i < data.length; i++) {
      const ch = data[i];

      // Accumulate escape sequences
      if (this.escBuf.length > 0) {
        this.escBuf += ch;

        // CSI sequences: ESC [ ... letter
        if (this.escBuf.length === 2 && ch === "[") continue;
        if (this.escBuf.length >= 3 && this.escBuf[1] === "[") {
          if (/[A-Za-z~]/.test(ch)) {
            this.handleEscape(this.escBuf);
            this.escBuf = "";
          } else if (this.escBuf.length > 8) {
            this.escBuf = "";
          }
          continue;
        }
        this.escBuf = "";
        continue;
      }

      if (ch === "\x1b") {
        this.escBuf = "\x1b";
        continue;
      }

      // Ctrl+L (0x0c) — exit
      if (ch === "\x0c") {
        this.onExitCb?.();
        return;
      }

      // Ctrl+C (0x03) — clear current line
      if (ch === "\x03") {
        this.write("^C\n");
        this.clearLine();
        continue;
      }

      // Ctrl+D (0x04) — exit if line is empty
      if (ch === "\x04") {
        if (this.line.length === 0) {
          this.onExitCb?.();
          return;
        }
        this.deleteChar();
        continue;
      }

      // Ctrl+A — home
      if (ch === "\x01") { this.moveHome(); continue; }

      // Ctrl+E — end
      if (ch === "\x05") { this.moveEnd(); continue; }

      // Ctrl+K — kill to end of line
      if (ch === "\x0b") { this.killLine(); continue; }

      // Ctrl+U — clear line
      if (ch === "\x15") { this.clearLine(); continue; }

      // Enter (CR)
      if (ch === "\r" || ch === "\n") {
        this.submit();
        continue;
      }

      // Backspace (DEL)
      if (ch === "\x7f") {
        this.backspace();
        continue;
      }

      // Tab — ignore (future: completion)
      if (ch === "\t") continue;

      // Ctrl+Z — ignore (would suspend parent process)
      if (ch === "\x1a") continue;

      // Printable character
      if (ch >= " ") {
        this.insertChar(ch);
      }
    }
  }

  private handleEscape(seq: string): void {
    if (seq === "\x1b[A") { this.historyUp(); return; }     // Up
    if (seq === "\x1b[B") { this.historyDown(); return; }   // Down
    if (seq === "\x1b[C") { this.moveRight(); return; }     // Right
    if (seq === "\x1b[D") { this.moveLeft(); return; }      // Left
    if (seq === "\x1b[H") { this.moveHome(); return; }      // Home
    if (seq === "\x1b[F") { this.moveEnd(); return; }       // End
    if (seq === "\x1b[3~") { this.deleteChar(); return; }   // Delete
    if (seq === "\x1b[1~") { this.moveHome(); return; }     // Home (alt)
    if (seq === "\x1b[4~") { this.moveEnd(); return; }      // End (alt)
  }

  // ── Header ──────────────────────────────────────────────────────────

  drawHeader(): void {
    const manager = this.getManager();
    const mode = (this._ctx.bus.get("session.mode") as string) ?? "default";
    const files = this._ctx.bus.get("session.files") as { count: number; added: number; removed: number } | undefined;
    const tokens = this._ctx.bus.get("session.tokens") as number | undefined;
    const ralph = this._ctx.bus.get("status.ralph") as { active?: boolean; iteration?: number } | undefined;

    const parts: string[] = [];

    if (manager && manager.sessions.size > 1) {
      parts.push(`Session: ${BOLD}${manager.activeId}${RESET} [${this._ctx.profile}]`);
    } else {
      parts.push(`Profile: ${BOLD}${this._ctx.profile}${RESET}`);
    }

    parts.push(`Mode: ${BOLD}${mode}${RESET}`);
    if (files && files.count > 0) {
      parts.push(`${files.count} files ${GREEN}+${files.added}${RESET} ${YELLOW}-${files.removed}${RESET}`);
    }
    if (tokens && tokens > 0) {
      const k = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`;
      parts.push(`${k} tokens`);
    }
    if (ralph?.active) {
      parts.push(`Ralph: ${GREEN}ON${RESET} (${ralph.iteration ?? 0})`);
    }

    const info = parts.join(` ${DIM}\u00b7${RESET} `);
    const innerWidth = Math.max(this.getColumns() - 4, 40);

    this.write(`${CYAN}\u2554\u2550\u2550 Claudio Terminal ${"\u2550".repeat(Math.max(innerWidth - 19, 1))}\u2557${RESET}\n`);
    this.write(`${CYAN}\u2551${RESET}  ${info}${" ".repeat(Math.max(0, innerWidth - stripVisible(info)))}${CYAN}\u2551${RESET}\n`);
    this.write(`${CYAN}\u255a${"\u2550".repeat(innerWidth + 2)}\u255d${RESET}\n`);
  }

  // ── SessionManager helper ───────────────────────────────────────────

  private getManager(): SessionManager | null {
    return (this._ctx.bus.get("sessions.manager") as SessionManager) ?? null;
  }

  // ── Command dispatch ────────────────────────────────────────────────

  dispatch(input: string): void {
    const parts = input.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1);

    switch (cmd) {
      // Session management
      case "sessions": case "ss": return this.cmdSessions();
      case "new": return this.cmdNew(args);
      case "switch": case "sw": return this.cmdSwitch(args[0]);
      case "kill": return this.cmdKill(args[0]);
      case "rename": return this.cmdRename(args[0], args[1]);

      // Inspection
      case "state": return this.cmdState();
      case "bus": return this.cmdBus(args[0]);
      case "ralph": return this.cmdRalph(args[0]);
      case "send": return this.cmdSend(args.join(" "));
      case "tasks": return this.cmdTasks();
      case "mode": return this.cmdMode();
      case "tokens": return this.cmdTokens();
      case "message": return this.cmdMessage();
      case "plugins": return this.cmdPlugins();
      case "web": case "url": return this.cmdWeb();
      case "clear": this.write(CLEAR_SCREEN); this.drawHeader(); this.write("\n"); return;
      case "help": return this.cmdHelp();
      case "exit": case "quit": case "q": this.onExitCb?.(); return;
      default:
        this.write(`${YELLOW}Unknown command: ${cmd}${RESET}. Type ${DIM}'help'${RESET} for available commands.\n`);
    }
  }

  // ── Session commands ────────────────────────────────────────────────

  private cmdSessions(): void {
    const manager = this.getManager();
    if (!manager) { this.write(`${DIM}(session manager not available)${RESET}\n`); return; }

    const sessions = manager.list();
    if (sessions.length === 0) {
      this.write(`${DIM}(no sessions)${RESET}\n`);
      return;
    }

    for (const s of sessions) {
      const marker = s.active ? `${GREEN}*${RESET}` : " ";
      const profile = `${DIM}[${s.profile}]${RESET}`;

      if (s.exited) {
        this.write(`  ${marker} ${s.id.padEnd(12)} ${profile}  ${DIM}(exited: ${s.exitCode})${RESET}\n`);
      } else {
        const parts: string[] = [];
        if (s.active) {
          const mode = (this._ctx.bus.get("session.mode") as string) ?? "";
          const filesData = this._ctx.bus.get("session.files") as { count: number; added: number; removed: number } | undefined;
          const tokens = (this._ctx.bus.get("session.tokens") as number) ?? 0;
          const ralph = this._ctx.bus.get("status.ralph") as { active?: boolean; iteration?: number } | undefined;

          if (mode && mode !== "default") parts.push(mode === "bypass" ? "bypass" : mode);
          if (filesData && filesData.count > 0) parts.push(`${filesData.count}f +${filesData.added}-${filesData.removed}`);
          if (tokens > 0) {
            const k = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`;
            parts.push(`${k} tok`);
          }
          if (ralph?.active) parts.push(`ralph ON (${ralph.iteration ?? 0})`);
        }

        const stateStr = parts.length > 0 ? `  ${DIM}${parts.join(" \u00b7 ")}${RESET}` : "";
        this.write(`  ${marker} ${s.id.padEnd(12)} ${profile}${stateStr}\n`);
      }
    }
  }

  private cmdNew(args: string[]): void {
    const manager = this.getManager();
    if (!manager) { this.write(`${DIM}(session manager not available)${RESET}\n`); return; }

    let id: string | undefined;
    let profileArg: string | undefined;
    let cwdArg: string | undefined;
    const claudeArgs: string[] = [];

    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--profile" && args[i + 1]) {
        profileArg = args[++i];
      } else if (args[i] === "--cwd" && args[i + 1]) {
        cwdArg = args[++i];
      } else if (!id && !args[i].startsWith("--")) {
        id = args[i];
      } else {
        claudeArgs.push(args[i]);
      }
    }

    if (!id) {
      let n = manager.sessions.size + 1;
      while (manager.sessions.has(`session-${n}`)) n++;
      id = `session-${n}`;
    }

    if (manager.sessions.has(id)) {
      this.write(`${RED}Session "${id}" already exists.${RESET}\n`);
      return;
    }

    this.write(`${DIM}Spawning session "${id}"${profileArg ? ` with profile "${profileArg}"` : ""}${cwdArg ? ` in ${cwdArg}` : ""}...${RESET}\n`);

    manager.create(id, {
      profile: profileArg,
      cwd: cwdArg,
      claudeArgs: claudeArgs.length > 0 ? claudeArgs : undefined,
      activate: true,
    }).then(() => {
      this.onExitCb?.();
    }).catch((err: Error) => {
      this.write(`${RED}Failed to create session: ${err.message}${RESET}\n`);
      if (this.active) this.drawPrompt();
    });
  }

  private cmdSwitch(id?: string): void {
    const manager = this.getManager();
    if (!manager) { this.write(`${DIM}(session manager not available)${RESET}\n`); return; }

    if (!id) {
      this.write(`${YELLOW}Usage: switch <session-id>${RESET}\n`);
      return;
    }

    if (!manager.sessions.has(id)) {
      this.write(`${RED}Session "${id}" not found.${RESET}\n`);
      return;
    }

    const session = manager.sessions.get(id)!;
    if (session.exitCode !== undefined) {
      this.write(`${RED}Session "${id}" has exited (code ${session.exitCode}).${RESET}\n`);
      return;
    }

    if (manager.activeId === id) {
      this.write(`${DIM}Already on session "${id}".${RESET}\n`);
      return;
    }

    try {
      manager.switch(id);
      this.onExitCb?.();
    } catch (err: unknown) {
      this.write(`${RED}${(err as Error).message}${RESET}\n`);
    }
  }

  private cmdKill(id?: string): void {
    const manager = this.getManager();
    if (!manager) { this.write(`${DIM}(session manager not available)${RESET}\n`); return; }

    if (!id) {
      this.write(`${YELLOW}Usage: kill <session-id>${RESET}\n`);
      return;
    }

    if (!manager.sessions.has(id)) {
      this.write(`${RED}Session "${id}" not found.${RESET}\n`);
      return;
    }

    manager.kill(id);
    this.write(`${DIM}Sent SIGTERM to session "${id}".${RESET}\n`);
  }

  private cmdRename(oldId?: string, newId?: string): void {
    const manager = this.getManager();
    if (!manager) { this.write(`${DIM}(session manager not available)${RESET}\n`); return; }

    if (!oldId || !newId) {
      this.write(`${YELLOW}Usage: rename <old-id> <new-id>${RESET}\n`);
      return;
    }

    try {
      manager.rename(oldId, newId);
      this.write(`${DIM}Renamed "${oldId}" to "${newId}".${RESET}\n`);
    } catch (err: unknown) {
      this.write(`${RED}${(err as Error).message}${RESET}\n`);
    }
  }

  // ── Inspection commands ─────────────────────────────────────────────

  private cmdState(): void {
    const state = this._ctx.bus.get("session.state") as Record<string, unknown> | undefined;
    if (!state) {
      this.write(`${DIM}(no session state yet)${RESET}\n`);
      return;
    }

    const mode = state.mode ?? "default";
    const files = state.files as { count: number; added: number; removed: number } | undefined;
    const activity = state.activity as { label: string; duration?: string } | undefined;
    const tokens = state.totalTokens as number | undefined;
    const tasks = state.tasks as { completed: number; total: number; current?: string } | undefined;
    const blocking = state.blocking as boolean | undefined;
    const blockingType = state.blockingType as string | undefined;

    this.write(`  ${DIM}mode:${RESET}     ${mode}\n`);
    if (files) {
      this.write(`  ${DIM}files:${RESET}    ${files.count} (${GREEN}+${files.added}${RESET} ${YELLOW}-${files.removed}${RESET})\n`);
    }
    if (activity) {
      this.write(`  ${DIM}activity:${RESET} ${activity.label}${activity.duration ? ` (${activity.duration})` : ""}\n`);
    }
    if (tokens && tokens > 0) {
      const k = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`;
      this.write(`  ${DIM}tokens:${RESET}   ${k}\n`);
    }
    if (tasks && tasks.total > 0) {
      this.write(`  ${DIM}tasks:${RESET}    ${tasks.completed}/${tasks.total}${tasks.current ? ` (${tasks.current})` : ""}\n`);
    }
    if (blocking) {
      this.write(`  ${DIM}blocking:${RESET} ${YELLOW}${blockingType ?? "yes"}${RESET}\n`);
    }
  }

  private cmdBus(prefix?: string): void {
    const p = prefix ?? "session.";
    const entries = this._ctx.bus.getByPrefix(p);

    if (entries.size === 0) {
      this.write(`${DIM}(no bus entries with prefix "${p}")${RESET}\n`);
      return;
    }

    for (const [key, value] of entries) {
      const display = typeof value === "object" ? JSON.stringify(value) : String(value);
      const truncated = display.length > 120 ? display.slice(0, 117) + "..." : display;
      this.write(`  ${DIM}${key}:${RESET} ${truncated}\n`);
    }
  }

  private cmdRalph(arg?: string): void {
    const ralph = this._ctx.bus.get("status.ralph") as {
      active?: boolean; iteration?: number; maxIterations?: number;
    } | undefined;

    if (!arg) {
      if (!ralph) {
        this.write(`${DIM}Ralph not initialized.${RESET} Use ${CYAN}ralph on${RESET} to start.\n`);
      } else {
        this.write(`  ${DIM}active:${RESET}     ${ralph.active ? `${GREEN}ON${RESET}` : "OFF"}\n`);
        this.write(`  ${DIM}iteration:${RESET}  ${ralph.iteration ?? 0} / ${ralph.maxIterations ?? 50}\n`);
      }
      return;
    }

    if (arg === "on" || arg === "off" || arg === "toggle") {
      this._ctx.bus.emit("ralph.command", arg);
    } else {
      this.write(`${YELLOW}Usage: ralph [on|off|toggle]${RESET}\n`);
    }
  }

  private cmdSend(text: string): void {
    if (!text) {
      this.write(`${YELLOW}Usage: send <text>${RESET}\n`);
      return;
    }
    this._ctx.write(text + "\r");
    this.write(`${DIM}Sent to PTY: ${RESET}${text}\n`);
  }

  private cmdTasks(): void {
    const tasks = this._ctx.bus.get("session.tasks") as {
      total: number; completed: number; inProgress: number; pending: number;
      items: Array<{ name: string; status: string }>;
    } | undefined;

    if (!tasks || tasks.total === 0) {
      this.write(`${DIM}(no tasks tracked)${RESET}\n`);
      return;
    }

    this.write(`  ${tasks.completed}/${tasks.total} completed\n\n`);
    for (const item of tasks.items) {
      let glyph: string;
      switch (item.status) {
        case "completed": glyph = `${GREEN}\u2714${RESET}`; break;
        case "in_progress": glyph = `${CYAN}\u25cf${RESET}`; break;
        default: glyph = `${DIM}\u25cb${RESET}`;
      }
      this.write(`  ${glyph} ${item.name}\n`);
    }
  }

  private cmdMode(): void {
    const mode = (this._ctx.bus.get("session.mode") as string) ?? "default";
    const files = this._ctx.bus.get("session.files") as { count: number; added: number; removed: number } | undefined;

    this.write(`  ${DIM}mode:${RESET}  ${mode}\n`);
    if (files) {
      this.write(`  ${DIM}files:${RESET} ${files.count} (${GREEN}+${files.added}${RESET} ${YELLOW}-${files.removed}${RESET})\n`);
    }
  }

  private cmdTokens(): void {
    const tokens = (this._ctx.bus.get("session.tokens") as number) ?? 0;
    if (tokens === 0) {
      this.write(`${DIM}(no token data yet)${RESET}\n`);
      return;
    }
    const k = tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : `${tokens}`;
    this.write(`  ${DIM}tokens:${RESET} ${k}\n`);
  }

  private cmdMessage(): void {
    const msg = (this._ctx.bus.get("session.lastMessage") as string) ?? "";
    if (!msg) {
      this.write(`${DIM}(no message captured yet)${RESET}\n`);
      return;
    }
    const lines = msg.split("\n");
    const shown = lines.slice(0, 20);
    for (const l of shown) this.write(`  ${l}\n`);
    if (lines.length > 20) {
      this.write(`  ${DIM}... (${lines.length - 20} more lines)${RESET}\n`);
    }
  }

  private cmdWeb(): void {
    const url = this._ctx.bus.get("web.url") as string | undefined;
    const webToken = this._ctx.bus.get("web.token") as string | undefined;
    if (!url) {
      this.write(`${DIM}(web server not running)${RESET}\n`);
      return;
    }
    this.write(`  ${DIM}URL:${RESET}   ${CYAN}${url}/#token=${webToken}${RESET}\n`);
  }

  private cmdPlugins(): void {
    const entries = this._ctx.bus.getByPrefix("status.");
    const pluginNames = new Set<string>();
    for (const key of entries.keys()) {
      const parts = key.split(".");
      if (parts.length >= 2) pluginNames.add(parts[1]);
    }

    this.write(`  ${DIM}Active status sources:${RESET}\n`);
    for (const name of pluginNames) {
      this.write(`    ${GREEN}\u2022${RESET} ${name}\n`);
    }
    this.write(`\n  ${DIM}Profile:${RESET} ${this._ctx.profile}\n`);
  }

  private cmdHelp(): void {
    const cmds = [
      ["", `${BOLD}Sessions${RESET}`],
      ["sessions / ss", "List all sessions with status"],
      ["new [id] [--profile] [--cwd]", "Spawn a new Claude session"],
      ["switch / sw <id>", "Switch to a session"],
      ["kill <id>", "Kill a background session"],
      ["rename <old> <new>", "Rename a session"],
      ["", ""],
      ["", `${BOLD}Inspection${RESET}`],
      ["state", "Full session state (mode, files, tokens, activity, tasks)"],
      ["bus [prefix]", "Dump bus entries (default: session.)"],
      ["ralph [on|off]", "Show ralph status or toggle"],
      ["send <text>", "Inject text into Claude's PTY stdin"],
      ["tasks", "Pretty-print task list with statuses"],
      ["mode", "Show current permission mode + file stats"],
      ["tokens", "Show accumulated token count"],
      ["message", "Show Claude's last message"],
      ["plugins", "List active status sources"],
      ["web / url", "Show web server URL with auth token"],
      ["clear", "Clear the terminal screen"],
      ["help", "Show this help"],
      ["exit", "Return to Claude PTY (also: Ctrl+L, Ctrl+D, quit, q)"],
    ];

    this.write("\n");
    for (const [name, desc] of cmds) {
      if (!name && desc) {
        this.write(`  ${desc}\n`);
      } else if (!name) {
        this.write("\n");
      } else {
        this.write(`  ${CYAN}${name.padEnd(22)}${RESET}${desc}\n`);
      }
    }
    this.write("\n");
  }

  // ── Lifecycle ───────────────────────────────────────────────────────

  /** Reset line editor state (called on exit from local terminal) */
  reset(): void {
    this.line = "";
    this.cursor = 0;
    this.historyIdx = -1;
    this.escBuf = "";
    this.active = false;
  }
}

/** Length of visible characters (strip ANSI) */
function stripVisible(s: string): number {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

// ── Local terminal state (plugin-level) ───────────────────────────────

let ctx: PluginContext | null = null;
let localTerminal: ClaudioTerminal | null = null;
let active = false;

// ── Enter/Exit (local-only) ───────────────────────────────────────────

function enterTerminal(): void {
  if (!ctx || active) return;
  active = true;

  // Create local terminal instance (or reuse)
  if (!localTerminal) {
    localTerminal = new ClaudioTerminal({
      writeFn: (s) => process.stdout.write(s),
      ctx,
      onExit: exitTerminal,
    });
  }
  localTerminal.active = true;

  // Set bus gates
  ctx.bus.set("io.muted", true);
  ctx.bus.set("io.captured", true);

  // Subscribe to captured keystrokes
  ctx.bus.on("io.stdin", onKeystroke);

  // Switch to alternate screen buffer (saves Claude's screen)
  localTerminal.write(ALT_SCREEN_ON);
  localTerminal.write(CLEAR_SCREEN);
  localTerminal.drawHeader();
  localTerminal.write(`\nType ${DIM}'help'${RESET} for commands, ${DIM}'exit'${RESET} or ${DIM}Ctrl+L${RESET} to return to Claude.\n\n`);
  localTerminal.drawPrompt();
}

function exitTerminal(): void {
  if (!ctx || !active) return;
  active = false;

  // Unsubscribe
  ctx.bus.off("io.stdin", onKeystroke);

  // Clear bus gates
  ctx.bus.set("io.muted", false);
  ctx.bus.set("io.captured", false);

  // Restore main screen (Claude's previous display)
  process.stdout.write(ALT_SCREEN_OFF);
  process.stdout.write(SHOW_CURSOR);

  // Send SIGWINCH to PTY child so Claude re-renders its UI chrome
  const ptyPid = ctx.bus.get("pty.pid") as number | undefined;
  if (ptyPid) {
    try { process.kill(ptyPid, "SIGWINCH"); } catch { /* process may have exited */ }
  }

  // Reset local terminal instance
  if (localTerminal) localTerminal.reset();
}

function onKeystroke(data: unknown): void {
  localTerminal?.onKeystroke(data as string);
}

// ── Plugin export ────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "terminal",
  description: "Terminal Mode",

  order: { priority: -60, before: ["session-parser", "tmux-status", "ralph"] },

  keybindings: [
    {
      key: "\x0c", // Ctrl+L
      label: "Ctrl+L",
      description: "Toggle Claudio terminal mode",
      handler() {
        if (active) {
          exitTerminal();
        } else {
          enterTerminal();
        }
      },
    },
  ],

  async init(pluginCtx) {
    ctx = pluginCtx;

    // Auto-enter terminal mode when requested (e.g., after manual session kill)
    ctx.bus.on("terminal.enter", enterTerminal);
  },

  async destroy() {
    if (active) exitTerminal();
    if (ctx) ctx.bus.off("terminal.enter", enterTerminal);
    ctx = null;
    localTerminal = null;
    sharedHistory = [];
  },
};

export default plugin;
