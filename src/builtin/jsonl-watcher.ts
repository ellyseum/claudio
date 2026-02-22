/**
 * JSONL Watcher plugin — monitors Claude Code's conversation JSONL file
 * for structured events that complement PTY scraping.
 *
 * Claude Code writes every conversation event to a JSONL file at
 * `~/.claude/projects/<slug>/<uuid>.jsonl`. This plugin tails that file
 * and emits bus events for token usage, interrupts, compaction, tool calls,
 * plan mode transitions, model changes, and turn completion.
 *
 * Also intercepts plan mode via bridge hooks:
 *   PostToolUse on ExitPlanMode — captures the full plan markdown from
 *   the tool's input.plan field. Stores on bus as session.plan and emits
 *   session.planReady for consumers (Ralph, ACP, web UI).
 *
 * Events emitted (jsonl.* namespace):
 *   jsonl.usage          — per-API-call token breakdown
 *   jsonl.contextSize    — computed context window consumption
 *   jsonl.interrupted    — user cancelled Claude's response
 *   jsonl.compacted      — auto-compaction fired
 *   jsonl.turnComplete   — turn timing data
 *   jsonl.planMode.entered / .exiting — plan mode transitions
 *   jsonl.toolUse        — tool call names
 *   jsonl.modelChanged   — model swap detected
 *   session.planReady    — plan captured from ExitPlanMode
 *
 * Bus state keys:
 *   jsonl.contextSize, jsonl.contextPct, jsonl.model, jsonl.speed,
 *   jsonl.turnCount, jsonl.outputTokens, jsonl.compactionCount,
 *   jsonl.lastInterrupt, session.plan, session.planMode
 */

import { existsSync, readFileSync, readdirSync, statSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager, Session } from "../session.js";

// ── Model context window sizes ──────────────────────────────────────

const MODEL_CONTEXT_WINDOWS: Record<string, number> = {
  "claude-opus-4-6": 200_000,
  "claude-sonnet-4-6": 200_000,
  "claude-haiku-4-5-20251001": 200_000,
  "claude-sonnet-4-5-20241022": 200_000,
};
const DEFAULT_CONTEXT_WINDOW = 200_000;

// ── Per-session state ───────────────────────────────────────────────

interface JsonlSessionState {
  filePath: string | null;
  watcher: FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  lastOffset: number;
  lastMessageId: string | null;
  contextSize: number;
  outputTokens: number;
  model: string;
  speed: string;
  turnCount: number;
  compactionCount: number;
}

const sessionStates = new Map<string, JsonlSessionState>();

function createSessionState(): JsonlSessionState {
  return {
    filePath: null,
    watcher: null,
    pollTimer: null,
    lastOffset: 0,
    lastMessageId: null,
    contextSize: 0,
    outputTokens: 0,
    model: "",
    speed: "standard",
    turnCount: 0,
    compactionCount: 0,
  };
}

function cleanupSessionState(state: JsonlSessionState): void {
  if (state.watcher) {
    state.watcher.close();
    state.watcher = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

// ── JSONL path discovery ────────────────────────────────────────────

/**
 * Find the most recently modified .jsonl in Claude's project directory.
 * When configDir is provided (per-session sandbox), looks there instead of
 * global ~/.claude/.
 */
export function discoverJsonlPath(configDir: string | undefined, cwd: string): string | null {
  const slug = cwd.replace(/\//g, "-");
  const base = configDir ?? path.join(os.homedir(), ".claude");
  const dir = path.join(base, "projects", slug);

  try {
    const files = readdirSync(dir)
      .filter(f => f.endsWith(".jsonl") && !f.startsWith("."))
      .map(f => {
        try {
          const st = statSync(path.join(dir, f));
          return { name: f, mtime: st.mtimeMs };
        } catch {
          return null;
        }
      })
      .filter((f): f is { name: string; mtime: number } => f !== null)
      .sort((a, b) => b.mtime - a.mtime);

    if (files.length > 0) {
      return path.join(dir, files[0].name);
    }
  } catch {
    // Directory might not exist yet
  }
  return null;
}

// ── Line parsing ────────────────────────────────────────────────────

/** Exported for testing */
export function parseLine(
  line: string,
  state: JsonlSessionState,
  bus: { emit(e: string, d?: unknown): void; set(k: string, v: unknown): void },
): void {
  if (!line.trim()) return;

  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line);
  } catch {
    return; // Incomplete line (partial write)
  }

  const msg = obj.message as Record<string, unknown> | undefined;

  // ── Assistant messages: usage, tools, model ─────────────────────
  if (obj.type === "assistant" && msg) {
    const msgId = msg.id as string | undefined;

    // De-duplicate streaming fragments: same message.id appears multiple
    // times as content arrives. Take only the first occurrence for counting
    // (usage fields are identical across fragments).
    if (msgId && msgId === state.lastMessageId) return;
    if (msgId) state.lastMessageId = msgId;

    // Token usage
    const usage = msg.usage as Record<string, unknown> | undefined;
    if (usage) {
      const inputTokens = (usage.input_tokens as number) ?? 0;
      const cacheCreation = (usage.cache_creation_input_tokens as number) ?? 0;
      const cacheRead = (usage.cache_read_input_tokens as number) ?? 0;
      const outputTokens = (usage.output_tokens as number) ?? 0;
      const total = inputTokens + cacheCreation + cacheRead;
      const speed = (usage.speed as string) ?? "standard";

      state.contextSize = total;
      state.outputTokens += outputTokens;
      state.turnCount++;

      const model = (msg.model as string) ?? "";
      const windowSize = MODEL_CONTEXT_WINDOWS[model] ?? DEFAULT_CONTEXT_WINDOW;
      const pct = Math.max(0, Math.round((1 - total / windowSize) * 100));

      bus.set("jsonl.contextSize", total);
      bus.set("jsonl.contextPct", pct);
      bus.set("jsonl.outputTokens", state.outputTokens);
      bus.set("jsonl.turnCount", state.turnCount);
      bus.emit("jsonl.usage", {
        inputTokens, cacheCreation, cacheRead, outputTokens, total, pct, speed,
      });
      bus.emit("jsonl.contextSize", { tokens: total, pct, model });

      // Model tracking
      if (model && model !== state.model) {
        const from = state.model;
        state.model = model;
        bus.set("jsonl.model", model);
        if (from) bus.emit("jsonl.modelChanged", { from, to: model });
      }

      // Speed tracking
      if (speed && speed !== state.speed) {
        state.speed = speed;
        bus.set("jsonl.speed", speed);
      }
    }

    // Tool calls (in message.content array)
    const content = msg.content as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c.type !== "tool_use") continue;
        const name = c.name as string;
        const id = c.id as string;
        bus.emit("jsonl.toolUse", { name, id });
        if (name === "EnterPlanMode") {
          bus.emit("jsonl.planMode.entered", { timestamp: obj.timestamp });
        }
        if (name === "ExitPlanMode") {
          bus.emit("jsonl.planMode.exiting", { timestamp: obj.timestamp });
        }
      }
    }
  }

  // ── User messages: interrupt detection ──────────────────────────
  if (obj.type === "user" && msg) {
    const checkInterrupt = (text: string) => {
      if (text.includes("[Request interrupted by user")) {
        const type = text.includes("for tool use") ? "tool_use" : "response";
        bus.set("jsonl.lastInterrupt", obj.timestamp as string);
        bus.emit("jsonl.interrupted", { type, timestamp: obj.timestamp });
      }
    };

    // Content can be a string or an array of content blocks
    if (typeof msg.content === "string") {
      checkInterrupt(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const c of msg.content as Array<Record<string, unknown>>) {
        if (c.type === "text" && typeof c.text === "string") {
          checkInterrupt(c.text);
        }
      }
    }
  }

  // ── System messages: compaction + turn duration ─────────────────
  if (obj.type === "system") {
    if (obj.subtype === "compact_boundary") {
      state.compactionCount++;
      bus.set("jsonl.compactionCount", state.compactionCount);
      const meta = obj.compactMetadata as Record<string, unknown> | undefined;
      bus.emit("jsonl.compacted", {
        trigger: meta?.trigger,
        preTokens: meta?.preTokens,
        timestamp: obj.timestamp,
      });
    }

    if (obj.subtype === "turn_duration") {
      bus.emit("jsonl.turnComplete", {
        durationMs: obj.durationMs,
        timestamp: obj.timestamp,
      });
    }
  }
}

// ── File tailing ────────────────────────────────────────────────────

/** Read new bytes from the JSONL file and parse each complete line. */
function tailFile(state: JsonlSessionState, bus: PluginContext["bus"]): void {
  if (!state.filePath) return;

  let size: number;
  try {
    size = statSync(state.filePath).size;
  } catch {
    return; // File disappeared
  }

  if (size <= state.lastOffset) return;

  try {
    const fd = readFileSync(state.filePath, { encoding: "utf-8" });
    const chunk = fd.slice(state.lastOffset);
    state.lastOffset = size;

    const lines = chunk.split("\n");
    for (const line of lines) {
      if (line.trim()) parseLine(line, state, bus);
    }
  } catch {
    // Read error — skip this cycle
  }
}

/** Start watching a JSONL file for changes. */
function startWatching(state: JsonlSessionState, bus: PluginContext["bus"]): void {
  if (state.watcher) return;

  // Set initial offset to current file size (skip existing content)
  try {
    state.lastOffset = statSync(state.filePath!).size;
  } catch {
    state.lastOffset = 0;
  }

  try {
    state.watcher = watch(state.filePath!, (eventType) => {
      if (eventType === "change") {
        tailFile(state, bus);
      }
    });

    // Suppress unhandled 'error' events on the watcher (file deletion, etc.)
    state.watcher.on("error", () => {});
  } catch {
    // fs.watch not supported or file gone — fall back to polling
    state.pollTimer = setInterval(() => tailFile(state, bus), 1000);
  }
}

// ── Session wiring ──────────────────────────────────────────────────

function wireSession(session: Session, pluginCtx: PluginContext): void {
  const state = createSessionState();
  sessionStates.set(session.id, state);

  const configDir = session.env.CLAUDE_CONFIG_DIR;

  // Try to find the JSONL file immediately
  const jsonlPath = discoverJsonlPath(configDir, session.cwd);
  if (jsonlPath) {
    state.filePath = jsonlPath;
    startWatching(state, pluginCtx.bus);
  } else {
    // JSONL file may not exist yet (fresh session). Poll until found.
    let attempts = 0;
    state.pollTimer = setInterval(() => {
      attempts++;
      if (attempts > 60) {
        // Give up after 2 minutes
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = null;
        return;
      }

      const found = discoverJsonlPath(configDir, session.cwd);
      if (found) {
        if (state.pollTimer) clearInterval(state.pollTimer);
        state.pollTimer = null;
        state.filePath = found;
        startWatching(state, pluginCtx.bus);
      }
    }, 2000);
  }
}

// ── Plugin ──────────────────────────────────────────────────────────

let ctx: PluginContext | null = null;

const plugin: ClaudioPlugin = {
  name: "jsonl-watcher",
  description: "JSONL conversation file watcher",

  // After session-parser (-50), before context-awareness (-15)
  order: { priority: -45, after: ["session-parser"] },

  flags: [
    {
      name: "--no-jsonl-watch",
      type: "boolean",
      description: "Disable JSONL file watching",
      default: false,
    },
  ],

  bridgeHandlers: {
    async PreToolUse(req) {
      if (req.tool === "EnterPlanMode" && ctx) {
        ctx.bus.set("session.planMode", true);
        ctx.bus.emit("jsonl.planMode.entered", { timestamp: new Date().toISOString() });
      }
      return { exitCode: 0 };
    },

    async PostToolUse(req) {
      if (req.tool === "ExitPlanMode" && ctx && req.input) {
        try {
          const parsed = JSON.parse(req.input);
          const plan = parsed.plan as string | undefined;
          if (plan) {
            ctx.bus.set("session.plan", plan);
            ctx.bus.set("session.planMode", false);
            ctx.bus.emit("session.planReady", {
              plan,
              timestamp: new Date().toISOString(),
            });
          }
        } catch {
          // Malformed input — skip
        }
      }
      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.flags["--no-jsonl-watch"]) return;
    ctx = pluginCtx;

    const wireManager = (manager: SessionManager) => {
      // Wire existing sessions
      for (const [, session] of manager.sessions) {
        wireSession(session, pluginCtx);
      }

      // Wire future sessions
      manager.on("session-created", (session: Session) => {
        wireSession(session, pluginCtx);
      });

      // Clean up on session exit
      manager.on("session-exit", ({ id }: { id: string }) => {
        const state = sessionStates.get(id);
        if (state) {
          cleanupSessionState(state);
          sessionStates.delete(id);
        }
      });
    };

    // SessionManager may not be on bus yet — wait for it
    const busManager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
    if (busManager) {
      wireManager(busManager);
    } else {
      const check = () => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr) {
          wireManager(mgr);
          pluginCtx.bus.off("session", check);
        }
      };
      pluginCtx.bus.on("session", check);
      setTimeout(() => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr && sessionStates.size === 0) wireManager(mgr);
      }, 100);
    }
  },

  async destroy() {
    for (const [, state] of sessionStates) {
      cleanupSessionState(state);
    }
    sessionStates.clear();
    ctx = null;
  },
};

export default plugin;
