/**
 * Session tracker plugin — discovers conversation UUIDs from JSONL files
 * and persists a session map for resumption (`claudio last <name>`).
 *
 * On fresh sessions, immediately registers a conversation name (e.g. `claudio-main`)
 * on the bus and in `~/.claudio/session-map.json`, then polls the JSONL directory
 * to discover the conversation UUID (resume ID).
 *
 * On resumed sessions, re-establishes the session→name mapping and polls for
 * the resume ID in case it wasn't captured previously.
 *
 * Previously this plugin injected `/rename` into Claude's PTY — that's gone.
 * The session ID is pulled directly from JSONL files now.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager, Session } from "../session.js";

// ── Session Map (persistent) ─────────────────────────────────────────

interface SessionMapEntry {
  profile: string;
  resumeId: string | null;
  updatedAt: string;
}

type SessionMap = Record<string, SessionMapEntry>;

const CLAUDIO_HOME = path.join(os.homedir(), ".claudio");
const MAP_FILE = path.join(CLAUDIO_HOME, "session-map.json");

function loadSessionMap(): SessionMap {
  try {
    if (existsSync(MAP_FILE)) {
      return JSON.parse(readFileSync(MAP_FILE, "utf-8"));
    }
  } catch {
    // Corrupted file — start fresh
  }
  return {};
}

function saveSessionMap(map: SessionMap): void {
  try {
    mkdirSync(CLAUDIO_HOME, { recursive: true });
    writeFileSync(MAP_FILE, JSON.stringify(map, null, 2) + "\n");
  } catch {
    // Non-fatal — session map is a convenience, not critical
  }
}

/** Exported for last.ts and other consumers */
export function getSessionMap(): SessionMap {
  return loadSessionMap();
}

/** Look up a resume ID by conversation name */
export function getResumeId(name: string): string | null {
  const map = loadSessionMap();
  return map[name]?.resumeId ?? null;
}

/** Get the most recently updated entry */
export function getMostRecent(): { name: string; entry: SessionMapEntry } | null {
  const map = loadSessionMap();
  let best: { name: string; entry: SessionMapEntry } | null = null;
  for (const [name, entry] of Object.entries(map)) {
    if (!best || entry.updatedAt > best.entry.updatedAt) {
      best = { name, entry };
    }
  }
  return best;
}

/** Get the entry for a specific profile */
export function getByProfile(profile: string): { name: string; entry: SessionMapEntry } | null {
  const map = loadSessionMap();
  for (const [name, entry] of Object.entries(map)) {
    if (entry.profile === profile) return { name, entry };
  }
  return null;
}

// ── Plugin state ─────────────────────────────────────────────────────

// Track which conversation name belongs to which session (for resumeId capture)
const sessionToName = new Map<string, string>();

let ctx: PluginContext | null = null;

/** Check if a session was started with --resume or --continue */
function isResumeSession(session: Session): boolean {
  return session.args.some(
    (arg, i, arr) => arg === "--resume" || arg === "--continue" ||
      (i > 0 && arr[i - 1] === "--resume"),
  );
}

/** Register a conversation name on the bus and persist to session map */
function registerName(session: Session, name: string, pluginCtx: PluginContext): void {
  sessionToName.set(session.id, name);

  // Store on bus
  pluginCtx.bus.set(`sessions.${session.id}.conversationName`, name);
  const manager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
  if (manager && manager.activeId === session.id) {
    pluginCtx.bus.set("session.conversationName", name);
  }

  // Persist to session map (resumeId will be null until captured)
  const map = loadSessionMap();
  if (!map[name]) {
    map[name] = {
      profile: session.profile,
      resumeId: null,
      updatedAt: new Date().toISOString(),
    };
    saveSessionMap(map);
  }
}

/**
 * Discover the conversation ID by finding the most recently modified .jsonl
 * in Claude's project-specific directory. When configDir is provided (per-session
 * sandbox), looks there instead of global ~/.claude/.
 */
function discoverConversationId(configDir: string | undefined, cwd: string): string | null {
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
      return files[0].name.replace(/\.jsonl$/, "");
    }
  } catch {
    // Directory might not exist yet
  }
  return null;
}

/**
 * Poll for the conversation's JSONL file to appear and capture the
 * conversation UUID as resumeId. Works for both fresh and resumed sessions.
 */
function captureResumeIdEarly(session: Session, pluginCtx: PluginContext): void {
  const configDir = session.env.CLAUDE_CONFIG_DIR;
  const cwd = session.cwd;
  let attempts = 0;
  const maxAttempts = 30; // 15 seconds

  const poll = setInterval(() => {
    attempts++;
    if (attempts > maxAttempts || session.exitCode !== undefined) {
      clearInterval(poll);
      return;
    }

    const conversationId = discoverConversationId(configDir, cwd);
    if (!conversationId) return;

    clearInterval(poll);

    // Only set if not already captured
    const current = pluginCtx.bus.get("session.resumeId") as string | undefined;
    if (!current || current === "") {
      pluginCtx.bus.set("session.resumeId", conversationId);
      pluginCtx.bus.emit("status");
    }

    // Update session map with the discovered ID
    const name = sessionToName.get(session.id);
    if (name) {
      const map = loadSessionMap();
      if (map[name] && !map[name].resumeId) {
        map[name].resumeId = conversationId;
        map[name].updatedAt = new Date().toISOString();
        saveSessionMap(map);
      }
    }
  }, 500);
}

/** Watch the bus for resumeId capture and persist it to the session map */
function watchForResumeId(pluginCtx: PluginContext): void {
  let lastSeenResumeId: string | null = null;

  pluginCtx.bus.on("status", () => {
    const resumeId = pluginCtx.bus.get("session.resumeId") as string | undefined;
    if (!resumeId || resumeId === lastSeenResumeId) return;
    lastSeenResumeId = resumeId;

    // Find the conversation name for the active session
    const manager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
    if (!manager) return;

    const activeId = manager.activeId;
    const name = sessionToName.get(activeId)
      || pluginCtx.bus.get(`sessions.${activeId}.conversationName`) as string | undefined
      || pluginCtx.bus.get("session.conversationName") as string | undefined;

    if (!name) return;

    // Update the session map with the resume ID
    const map = loadSessionMap();
    if (map[name]) {
      map[name].resumeId = resumeId;
      map[name].updatedAt = new Date().toISOString();
      saveSessionMap(map);
    }
  });
}

// ── Plugin ───────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "auto-rename",
  description: "Session Tracker",

  // After session-parser (-50) so state detection works, before ralph (-10)
  order: { priority: -40, after: ["session-parser"] },

  flags: [
    {
      name: "--claudio-no-rename",
      type: "boolean",
      description: "Disable session tracking for fresh sessions",
      default: false,
    },
    {
      name: "--claudio-rename-prefix",
      type: "string",
      description: "Prefix for session names (default: 'claudio')",
      default: "claudio",
    },
  ],

  async init(pluginCtx) {
    if (pluginCtx.flags["--claudio-no-rename"]) return;
    ctx = pluginCtx;

    const prefix = (pluginCtx.flags["--claudio-rename-prefix"] as string) || "claudio";

    // Watch for resumeId capture from core.ts hook
    watchForResumeId(pluginCtx);

    const wireManager = (manager: SessionManager) => {
      // Wire existing sessions
      for (const [, session] of manager.sessions) {
        const name = `${prefix}-${session.id}`;
        registerName(session, name, pluginCtx);
        captureResumeIdEarly(session, pluginCtx);
      }

      // Wire future sessions
      manager.on("session-created", (session: Session) => {
        const name = `${prefix}-${session.id}`;
        registerName(session, name, pluginCtx);
        captureResumeIdEarly(session, pluginCtx);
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
        if (mgr) wireManager(mgr);
      }, 100);
    }
  },

  async destroy() {
    sessionToName.clear();
    ctx = null;
  },
};

export default plugin;
