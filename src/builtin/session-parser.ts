/**
 * Session Parser plugin — extracts structured state from Claude Code's PTY output.
 *
 * Watches for 4 glyph families:
 *   ● (message)     — Claude's response text
 *   ⎿ (result)      — Tool/agent completion with stats
 *   ✢/✶/⠋… (spin)  — Activity spinner with live stats
 *   ⏵⏵/⏸/⏵ (mode)  — Permission mode + file stats
 *
 * Plus task tracking (◼/◻/✔) and blocking detection (y/n prompts).
 *
 * Per-session parsing: each session gets its own parser instance bound
 * directly to the PTY data event (fires even when backgrounded).
 * State published to `sessions.{id}.*` always, `session.*` for the active one.
 * Emits "session" on any change, "session.message" on complete messages.
 */

import { stripAnsi } from "../ansi.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager, Session } from "../session.js";

// ── Session State Model ─────────────────────────────────────────────

export interface SessionActivity {
  label: string;
  duration?: string;
  tokens?: string;
  thought?: string;
  raw: string;
}

export interface SessionResult {
  summary: string;
  toolUses?: number;
  tokens?: string;
  duration?: string;
  raw: string;
}

export interface SessionTask {
  name: string;
  status: "pending" | "in_progress" | "completed";
}

export interface SessionTasks {
  total: number;
  completed: number;
  inProgress: number;
  pending: number;
  current?: string;
  items: SessionTask[];
}

export interface SessionState {
  mode: "default" | "accept-edits" | "bypass" | "plan";
  model: string;
  files: { count: number; added: number; removed: number };
  activity: SessionActivity | null;
  lastResult: SessionResult | null;
  lastMessage: string;
  blocking: boolean;
  blockingType: "none" | "tool-approval" | "plan-approval" | "confirmation" | "input";
  tasks: SessionTasks;
  totalTokens: number;
  contextRemaining: number | null; // Percentage (0-100) from "Context left until auto-compact: X%"
}

// ── Regex patterns ──────────────────────────────────────────────────

// Mode line: ⏵⏵ bypass permissions on ... · 4 files +4 -3
const MODE_RE = /([⏵⏸]+)\s+(bypass permissions|accept edits|plan mode|default)\s+\w+.*?(\d+)\s+files?\s+\+(\d+)\s+-(\d+)/;

// Activity: spinner glyph + label + (stats)
// Spinner chars: ✢ ✶ ✽ ✻ ✦ ✧ ✣ and braille dots ⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷
const ACTIVITY_RE = /[✢✶✽✻✦✧✣⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+(.+?)\s*\(([^)]+)\)/;

// Result: ⎿  Done (24 tool uses · 80.7k tokens · 54s)
const RESULT_RE = /⎿\s+(\S.*?)\s*\(([^)]+)\)/;

// Message start: ● followed by text
const MSG_START_RE = /●\s+/;

// Blocking prompts
const TOOL_BLOCK_RE = /(?:Allow|Approve).*\?\s*\(?[yYnN]/;
const PLAN_BLOCK_RE = /plan\b.*\bapprove|exit plan mode|ExitPlanMode/i;
const CONFIRM_BLOCK_RE = /Do you want to proceed|Are you sure|Continue\?/i;

// Task glyphs (NOT ● — that's the message start marker)
const TASK_LINE_RE = /^\s*(◼|◻|✔|✓|☑)\s+(.+)/;

// Model name in mode line or status: "claude-opus-4-6", "Opus 4.6", "Sonnet 4.5"
const MODEL_RE = /(?:claude-)?(?:opus|sonnet|haiku)[\s-][\d.]+/i;

// Context remaining: "Context left until auto-compact: 42%"
const CONTEXT_RE = /Context left until auto-compact:\s*(\d+)%/;

// ── SessionParser class ─────────────────────────────────────────────

class SessionParser {
  readonly sessionId: string;
  private ctx: PluginContext;
  private isActive: () => boolean;
  private directWrite: ((data: string) => void) | null;
  private headless: boolean;

  private buffer = "";
  private capturingMessage = false;
  private messageBuf = "";
  private blockingTimeout: ReturnType<typeof setTimeout> | null = null;
  private modeDriftRetries = 0;

  readonly state: SessionState = {
    mode: "default",
    model: "",
    files: { count: 0, added: 0, removed: 0 },
    activity: null,
    lastResult: null,
    lastMessage: "",
    blocking: false,
    blockingType: "none",
    tasks: { total: 0, completed: 0, inProgress: 0, pending: 0, items: [] },
    totalTokens: 0,
    contextRemaining: null,
  };

  constructor(
    sessionId: string,
    ctx: PluginContext,
    isActive: () => boolean,
    directWrite: (data: string) => void,
    headless = false,
  ) {
    this.sessionId = sessionId;
    this.ctx = ctx;
    this.isActive = isActive;
    this.directWrite = directWrite;
    this.headless = headless;
  }

  /** Process a chunk of PTY output data */
  onData(data: string): void {
    const clean = stripAnsi(data);
    if (!clean) return;

    // Append to rolling buffer (bounded at 4KB)
    this.buffer += clean + "\n";
    if (this.buffer.length > 4096) this.buffer = this.buffer.slice(-2048);

    // Run parsers — any match triggers state publish
    let changed = false;
    changed = this.parseMode(clean) || changed;
    changed = this.parseActivity(clean) || changed;
    changed = this.parseResult(clean) || changed;
    changed = this.parseMessage(clean) || changed;
    changed = this.parseBlocking(clean) || changed;
    changed = this.parseTasks(clean) || changed;
    changed = this.parseModel(clean) || changed;
    changed = this.parseContextRemaining(clean) || changed;

    if (changed) this.publishState();
  }

  /** Publish this parser's state to the bus */
  publishState(): void {
    const { ctx, state, sessionId } = this;
    const active = this.isActive();

    // Always write per-session state
    ctx.bus.set(`sessions.${sessionId}.state`, { ...state });

    // If active, also write to session.* keys + emit events
    if (active) {
      ctx.bus.set("session.state", { ...state });
      ctx.bus.set("session.mode", state.mode);
      ctx.bus.set("session.model", state.model);
      ctx.bus.set("session.files", { ...state.files });
      ctx.bus.set("session.activity", state.activity ? { ...state.activity } : null);
      ctx.bus.set("session.lastMessage", state.lastMessage);
      ctx.bus.set("session.blocking", state.blocking);
      ctx.bus.set("session.tasks", { ...state.tasks, items: [...state.tasks.items] });
      ctx.bus.set("session.tokens", state.totalTokens);
      ctx.bus.set("session.contextRemaining", state.contextRemaining);

      // Compact status string for the overlay
      const parts: string[] = [];
      if (state.mode !== "default") parts.push(state.mode === "bypass" ? "bypass" : state.mode === "accept-edits" ? "edits" : "plan");
      if (state.files.count > 0) parts.push(`${state.files.count}f +${state.files.added} -${state.files.removed}`);
      if (state.totalTokens > 0) {
        const k = state.totalTokens >= 1000 ? `${(state.totalTokens / 1000).toFixed(1)}k` : `${state.totalTokens}`;
        parts.push(`${k} tok`);
      }
      if (state.tasks.total > 0) parts.push(`${state.tasks.completed}/${state.tasks.total} tasks`);
      if (state.contextRemaining !== null) parts.push(`ctx:${state.contextRemaining}%`);
      if (state.blocking) parts.push(`BLOCKED:${state.blockingType}`);

      if (parts.length > 0) {
        ctx.bus.set("status.session", parts.join(" · "));
      }

      ctx.bus.emit("session");
      ctx.bus.emit("status");
    }
  }

  destroy(): void {
    if (this.blockingTimeout) {
      clearTimeout(this.blockingTimeout);
      this.blockingTimeout = null;
    }
    this.directWrite = null;
  }

  // ── Parsers ───────────────────────────────────────────────────────

  /** Parse ·-separated stats from parenthesized text */
  private parseStats(raw: string): {
    duration?: string;
    tokens?: string;
    thought?: string;
    toolUses?: number;
  } {
    const segments = raw.split("·").map(s => s.trim());
    const result: ReturnType<SessionParser["parseStats"]> = {};

    for (const seg of segments) {
      if (/^\d+\s+tool\s+uses?$/.test(seg)) {
        result.toolUses = parseInt(seg, 10);
      } else if (/tokens$/.test(seg)) {
        result.tokens = seg;
      } else if (/^thought\s+for\s+/.test(seg)) {
        result.thought = seg;
      } else if (/^\d+[smh]$|^\d+m\s*\d+s$/.test(seg)) {
        result.duration = seg;
      } else if (/thinking$/.test(seg)) {
        result.thought = seg;
      }
    }

    return result;
  }

  /** Parse token count from a token string like "↓ 7.2k tokens" or "80.7k tokens" */
  private parseTokenCount(s: string): number {
    const m = s.match(/([\d.]+)(k?)\s*tokens/);
    if (!m) return 0;
    const val = parseFloat(m[1]);
    return m[2] === "k" ? val * 1000 : val;
  }

  private parseMode(clean: string): boolean {
    const m = clean.match(MODE_RE);
    if (!m) return false;

    const glyphs = m[1];
    const label = m[2].toLowerCase();

    let mode: SessionState["mode"] = "default";
    if (glyphs === "⏵⏵" || label.includes("bypass")) mode = "bypass";
    else if (glyphs === "⏸" || label.includes("plan")) mode = "plan";
    else if (glyphs === "⏵" || label.includes("accept")) mode = "accept-edits";

    // Mode drift recovery: headless sessions must stay in bypass
    if (this.headless && mode !== "bypass" && this.modeDriftRetries < 3) {
      this.modeDriftRetries++;
      this.ctx.bus.emit(`sessions.${this.sessionId}.modeDrift`, { from: "bypass", to: mode, retry: this.modeDriftRetries });
      // Send Shift+Tab to cycle back toward bypass mode
      if (this.directWrite) {
        setTimeout(() => this.directWrite!("\x1b[Z"), 500);
      }
    } else if (mode === "bypass") {
      this.modeDriftRetries = 0; // Reset on successful bypass
    }

    this.state.mode = mode;
    this.state.files = {
      count: parseInt(m[3], 10),
      added: parseInt(m[4], 10),
      removed: parseInt(m[5], 10),
    };
    return true;
  }

  private parseActivity(clean: string): boolean {
    const m = clean.match(ACTIVITY_RE);
    if (!m) return false;

    const label = m[1];
    const raw = m[2];
    const stats = this.parseStats(raw);

    this.state.activity = {
      label,
      duration: stats.duration,
      tokens: stats.tokens,
      thought: stats.thought,
      raw,
    };

    // Accumulate tokens
    if (stats.tokens) {
      const count = this.parseTokenCount(stats.tokens);
      if (count > this.state.totalTokens) {
        this.state.totalTokens = count;
      }
    }

    // Activity started — clear blocking state
    if (this.state.blocking) {
      this.clearBlocking();
    }

    return true;
  }

  private parseResult(clean: string): boolean {
    const m = clean.match(RESULT_RE);
    if (!m) return false;

    const summary = m[1];
    const raw = m[2];
    const stats = this.parseStats(raw);

    this.state.lastResult = {
      summary,
      toolUses: stats.toolUses,
      tokens: stats.tokens,
      duration: stats.duration,
      raw,
    };

    // Clear activity — result means action finished
    this.state.activity = null;

    // Accumulate tokens from result
    if (stats.tokens) {
      const count = this.parseTokenCount(stats.tokens);
      if (count > this.state.totalTokens) {
        this.state.totalTokens = count;
      }
    }

    return true;
  }

  private parseMessage(clean: string): boolean {
    if (MSG_START_RE.test(clean)) {
      // New message starting — finalize any previous message
      if (this.capturingMessage && this.messageBuf.length > 0) {
        this.state.lastMessage = this.messageBuf.trim();
        // Always emit per-session event (web UI has all sessions "active")
        this.ctx.bus.emit(`sessions.${this.sessionId}.message`, this.state.lastMessage);
        if (this.isActive()) {
          this.ctx.bus.emit("session.message", this.state.lastMessage);
        }
      }
      this.capturingMessage = true;
      this.messageBuf = clean.replace(MSG_START_RE, "");

      // Message started — clear blocking state
      if (this.state.blocking) {
        this.clearBlocking();
      }
      return true;
    }

    if (this.capturingMessage) {
      // Blank line or new glyph → end of message
      if (clean === "" || /^[⎿✢✶⏵⏸]/.test(clean)) {
        this.state.lastMessage = this.messageBuf.trim();
        this.capturingMessage = false;
        // Always emit per-session event (web UI has all sessions "active")
        this.ctx.bus.emit(`sessions.${this.sessionId}.message`, this.state.lastMessage);
        if (this.isActive()) {
          this.ctx.bus.emit("session.message", this.state.lastMessage);
        }
        return true;
      }
      this.messageBuf += "\n" + clean;
    }

    return false;
  }

  private parseBlocking(clean: string): boolean {
    if (TOOL_BLOCK_RE.test(clean)) {
      this.setBlocking("tool-approval");
      return true;
    }
    if (PLAN_BLOCK_RE.test(clean)) {
      this.setBlocking("plan-approval");
      return true;
    }
    if (CONFIRM_BLOCK_RE.test(clean)) {
      this.setBlocking("confirmation");
      return true;
    }
    return false;
  }

  private parseTasks(clean: string): boolean {
    const lines = clean.split("\n");
    let foundAny = false;

    for (const line of lines) {
      const m = line.match(TASK_LINE_RE);
      if (!m) continue;
      foundAny = true;

      const glyph = m[1];
      const name = m[2].trim();
      let status: SessionTask["status"] = "pending";

      if (glyph === "◼") status = "in_progress";
      else if (glyph === "✔" || glyph === "✓" || glyph === "☑") status = "completed";
      else if (glyph === "◻") status = "pending";

      // Update or add task
      const existing = this.state.tasks.items.find(t => t.name === name);
      if (existing) {
        existing.status = status;
      } else {
        this.state.tasks.items.push({ name, status });
      }
    }

    if (foundAny) {
      this.recountTasks();
      return true;
    }
    return false;
  }

  private parseModel(clean: string): boolean {
    const m = clean.match(MODEL_RE);
    if (!m) return false;
    const model = m[0].toLowerCase();
    if (model !== this.state.model) {
      this.state.model = model;
      return true;
    }
    return false;
  }

  private parseContextRemaining(clean: string): boolean {
    const m = clean.match(CONTEXT_RE);
    if (!m) return false;
    const pct = parseInt(m[1], 10);
    if (pct !== this.state.contextRemaining) {
      this.state.contextRemaining = pct;
      return true;
    }
    return false;
  }

  // ── Helpers ─────────────────────────────────────────────────────

  private setBlocking(type: SessionState["blockingType"]): void {
    this.state.blocking = true;
    this.state.blockingType = type;

    if (this.isActive()) {
      this.ctx.bus.set("session.blocking", true);
      this.ctx.bus.set("session.blockingType", type);
      this.ctx.bus.emit("session.blocking", { type });
    }

    // Emit per-session blocking event (for Queen escalation)
    this.ctx.bus.emit(`sessions.${this.sessionId}.blocked`, { type });

    // Headless sessions auto-approve after 3 seconds — no human to ask
    if (this.headless) {
      if (this.blockingTimeout) clearTimeout(this.blockingTimeout);
      this.blockingTimeout = setTimeout(() => {
        if (!this.state.blocking || !this.directWrite) return;
        this.directWrite("y\n");
        this.clearBlocking();
      }, 3000);
      return;
    }

    // Non-headless: use flag-based auto-response timeout
    const timeout = this.ctx.flags["--claudio-block-timeout"] as number | undefined;
    if (timeout && timeout > 0) {
      if (this.blockingTimeout) clearTimeout(this.blockingTimeout);
      this.blockingTimeout = setTimeout(() => {
        if (!this.state.blocking || !this.directWrite) return;
        const action = (this.ctx.flags["--claudio-block-default"] as string) ?? "deny";
        if (action === "approve") {
          this.directWrite("y\n");
        } else {
          this.directWrite("n\n");
        }
        this.clearBlocking();
      }, timeout * 1000);
    }
  }

  private clearBlocking(): void {
    this.state.blocking = false;
    this.state.blockingType = "none";
    if (this.blockingTimeout) {
      clearTimeout(this.blockingTimeout);
      this.blockingTimeout = null;
    }
  }

  private recountTasks(): void {
    const items = this.state.tasks.items;
    this.state.tasks.total = items.length;
    this.state.tasks.completed = items.filter(t => t.status === "completed").length;
    this.state.tasks.inProgress = items.filter(t => t.status === "in_progress").length;
    this.state.tasks.pending = items.filter(t => t.status === "pending").length;
    const current = items.find(t => t.status === "in_progress");
    this.state.tasks.current = current?.name;
  }
}

// ── Plugin state ────────────────────────────────────────────────────

let ctx: PluginContext | null = null;
const parsers = new Map<string, SessionParser>();

/** Get the parser for the active session */
function getActiveParser(): SessionParser | undefined {
  if (!ctx) return undefined;
  const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;
  if (!manager) return undefined;
  return parsers.get(manager.activeId);
}

/** Wire a new session to its own parser */
function wireSession(session: Session, pluginCtx: PluginContext, manager: SessionManager): void {
  const parser = new SessionParser(
    session.id,
    pluginCtx,
    () => manager.activeId === session.id,
    (data: string) => session.pty.write(data),
    session.headless ?? false,
  );
  parsers.set(session.id, parser);

  // Bind directly to PTY data — fires even when session is backgrounded
  session.pty.on("data", (data: string) => {
    parser.onData(data);
  });
}

/** On session switch, republish the new active parser's state to session.* keys */
function onSessionSwitch(): void {
  const activeParser = getActiveParser();
  if (activeParser) {
    activeParser.publishState();
  }
}

// ── Plugin ──────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "session-parser",
  description: "Session State",

  order: { priority: -50, before: ["tmux-status", "ralph"] },

  flags: [
    { name: "--claudio-no-parse", type: "boolean", description: "Disable session state parsing", default: false },
    { name: "--claudio-block-timeout", type: "number", description: "Auto-respond to blocks after N seconds (0=never)", default: 0 },
    { name: "--claudio-block-default", type: "string", description: "Default response for blocks: 'approve' or 'deny'", default: "deny" },
  ],

  async init(pluginCtx) {
    if (pluginCtx.flags["--claudio-no-parse"]) return;
    ctx = pluginCtx;

    // Clear any previous parsers
    for (const parser of parsers.values()) parser.destroy();
    parsers.clear();

    // Get SessionManager — may not be on bus yet (set after plugin init)
    const wireManagerSessions = (manager: SessionManager) => {
      // Wire existing sessions
      for (const [, session] of manager.sessions) {
        if (!parsers.has(session.id)) {
          wireSession(session, pluginCtx, manager);
        }
      }

      // Wire future sessions
      manager.on("session-created", (session: Session) => {
        if (!parsers.has(session.id)) {
          wireSession(session, pluginCtx, manager);
        }
      });

      // Republish active parser state on switch
      manager.on("session-switch", onSessionSwitch);

      // Clean up parsers on session exit
      manager.on("session-exit", ({ id }: { id: string }) => {
        const parser = parsers.get(id);
        if (parser) {
          parser.destroy();
          parsers.delete(id);
        }
      });
    };

    const busManager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
    if (busManager) {
      wireManagerSessions(busManager);
    } else {
      // Manager not yet on bus — wait for it (same pattern as web-server.ts)
      const check = () => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr) { wireManagerSessions(mgr); pluginCtx.bus.off("session", check); }
      };
      pluginCtx.bus.on("session", check);
      setTimeout(() => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr && parsers.size === 0) wireManagerSessions(mgr);
      }, 100);
    }
  },

  // onStdout is now a no-op — parsing happens via direct PTY binding
  onStdout(_data) {},

  async destroy() {
    for (const parser of parsers.values()) parser.destroy();
    parsers.clear();
    ctx = null;
  },
};

export default plugin;
