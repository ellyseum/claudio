/**
 * Auto-rename plugin — tags fresh Claude Code conversations with the Claudio
 * profile name so they're always discoverable on reconnect.
 *
 * On fresh sessions (no --resume in args), waits for Claude to be idle
 * (first mode line detected by session-parser) then sends `/rename claudio-<profile>`.
 *
 * Persists a session map to `~/.claudio/session-map.json`:
 *   { "claudio-dev": { profile: "dev", resumeId: "abc123", updatedAt: "..." } }
 *
 * When the resume ID is captured (by core.ts capture-resume-id hook), this
 * plugin persists it to the map. Other plugins (last.ts) read the map to
 * directly resume by name without relying on Claude's picker.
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

// Sessions pending rename — maps session ID to conversation name
const pendingRenames = new Map<string, string>();

// Sessions that have been renamed — prevents double-rename
const renamedSessions = new Set<string>();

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

/** Send /rename to a session's PTY and persist the mapping */
function doRename(session: Session, name: string, pluginCtx: PluginContext): void {
  if (renamedSessions.has(session.id)) return;
  renamedSessions.add(session.id);
  pendingRenames.delete(session.id);

  // Send the /rename command to Claude Code's PTY
  // Split write + enter with 500ms delay — Claude's PTY needs the pause
  // to register the text before the enter key (same pattern as ralph/auto-continue).
  session.pty.write(`/rename ${name}`);
  setTimeout(() => session.pty.write("\r"), 500);

  // Track session→name mapping for resumeId capture
  sessionToName.set(session.id, name);

  // Store on bus
  pluginCtx.bus.set(`sessions.${session.id}.conversationName`, name);
  const manager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
  if (manager && manager.activeId === session.id) {
    pluginCtx.bus.set("session.conversationName", name);
  }

  // Persist to session map (resumeId will be null until captured)
  const map = loadSessionMap();
  map[name] = {
    profile: session.profile,
    resumeId: null,
    updatedAt: new Date().toISOString(),
  };
  saveSessionMap(map);

  // Start polling for the conversation JSONL file to capture the UUID.
  // This handles fresh sessions where "Resuming..." is never printed.
  captureConversationId(session, name, pluginCtx);
}

/** Check if a session is idle (has mode line but no active tool/response) */
function isSessionIdle(sessionId: string, pluginCtx: PluginContext): boolean {
  const state = pluginCtx.bus.get(`sessions.${sessionId}.state`) as Record<string, unknown> | undefined;
  if (!state?.mode) return false;
  // activity = current tool/response in progress, blocking = waiting for user input
  return !state.activity && !state.blocking;
}

/** Wire session state watching — rename when Claude is truly idle */
function watchForReady(session: Session, name: string, pluginCtx: PluginContext): void {
  pendingRenames.set(session.id, name);

  // Listen for session-parser publishing state
  const checkReady = () => {
    if (!pendingRenames.has(session.id)) return;

    // Only rename when Claude is truly idle — mode present, no activity, not blocking
    if (isSessionIdle(session.id, pluginCtx)) {
      pluginCtx.bus.off("session", checkReady);
      // Small delay to ensure Claude is fully ready for input
      setTimeout(() => {
        if (pendingRenames.has(session.id)) {
          doRename(session, name, pluginCtx);
        }
      }, 500);
    }
  };

  pluginCtx.bus.on("session", checkReady);

  // Safety timeout — if Claude never goes idle within 30s, queue it instead
  // (bumped from 15s to allow for auto-continue to finish a turn)
  setTimeout(() => {
    if (pendingRenames.has(session.id)) {
      // Don't force-rename while busy — queue for next idle
      if (!isSessionIdle(session.id, pluginCtx)) {
        queueForNextIdle(session, name, pluginCtx);
      } else {
        doRename(session, name, pluginCtx);
      }
    }
  }, 30000);
}

/** Queue the rename to fire on next idle transition */
function queueForNextIdle(session: Session, name: string, pluginCtx: PluginContext): void {
  const onIdle = () => {
    if (!pendingRenames.has(session.id)) {
      pluginCtx.bus.off("session", onIdle);
      return;
    }
    if (isSessionIdle(session.id, pluginCtx)) {
      pluginCtx.bus.off("session", onIdle);
      setTimeout(() => {
        if (pendingRenames.has(session.id)) {
          doRename(session, name, pluginCtx);
        }
      }, 500);
    }
  };
  pluginCtx.bus.on("session", onIdle);
}

/**
 * Discover the conversation ID by finding the most recently modified .jsonl
 * in Claude's project-specific directory. Claude stores conversations as
 * `~/.claude/projects/<slug>/<uuid>.jsonl` — the filename IS the resume ID.
 */
function discoverConversationId(cwd: string): string | null {
  // Claude's project slug is the CWD with / replaced by -
  // Claude Code's slug: replace ALL / with - (including leading, giving "-home-...")
  const slug = cwd.replace(/\//g, "-");
  const dir = path.join(os.homedir(), ".claude", "projects", slug);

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
 * After a rename, poll for the conversation's JSONL file to appear and
 * capture the conversation UUID as resumeId. This handles fresh sessions
 * where "Resuming..." is never printed (so capture-resume-id doesn't fire).
 */
function captureConversationId(session: Session, name: string, pluginCtx: PluginContext): void {
  const cwd = session.cwd;
  let attempts = 0;
  const maxAttempts = 20; // 10 seconds

  const poll = setInterval(() => {
    attempts++;
    if (attempts > maxAttempts) {
      clearInterval(poll);
      return;
    }

    const conversationId = discoverConversationId(cwd);
    if (!conversationId) return;

    clearInterval(poll);

    // Update session map with the discovered ID
    const map = loadSessionMap();
    if (map[name] && !map[name].resumeId) {
      map[name].resumeId = conversationId;
      map[name].updatedAt = new Date().toISOString();
      saveSessionMap(map);
    }

    // Also set on bus so hot-reload can pick it up immediately
    pluginCtx.bus.set("session.resumeId", conversationId);
    pluginCtx.bus.emit("status");
  }, 500);
}

/** Watch the bus for resumeId capture and persist it to the session map */
function watchForResumeId(pluginCtx: PluginContext): void {
  // The capture-resume-id hook in core.ts sets session.resumeId on the bus.
  // We also need to catch it for non-active sessions via per-session state.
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
  description: "Auto-Rename",

  // After session-parser (-50) so state detection works, before ralph (-10)
  order: { priority: -40, after: ["session-parser"] },

  flags: [
    {
      name: "--claudio-no-rename",
      type: "boolean",
      description: "Disable automatic conversation rename on fresh sessions",
      default: false,
    },
    {
      name: "--claudio-rename-prefix",
      type: "string",
      description: "Prefix for auto-rename (default: 'claudio')",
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
      // Wire existing sessions (none should exist at init, but be safe)
      for (const [, session] of manager.sessions) {
        if (!isResumeSession(session) && !renamedSessions.has(session.id)) {
          const name = `${prefix}-${session.id}`;
          watchForReady(session, name, pluginCtx);
        } else if (isResumeSession(session)) {
          // On resume, re-establish the session→name mapping from the session map
          // so resumeId updates get persisted correctly
          const convName = `${prefix}-${session.id}`;
          const map = loadSessionMap();
          if (map[convName]) {
            sessionToName.set(session.id, convName);
            pluginCtx.bus.set(`sessions.${session.id}.conversationName`, convName);
          }
        }
      }

      // Wire future sessions
      manager.on("session-created", (session: Session) => {
        if (isResumeSession(session)) {
          // On resume, re-establish mapping
          const convName = `${prefix}-${session.id}`;
          const map = loadSessionMap();
          if (map[convName]) {
            sessionToName.set(session.id, convName);
            pluginCtx.bus.set(`sessions.${session.id}.conversationName`, convName);
          }
          return;
        }
        const name = `${prefix}-${session.id}`;
        watchForReady(session, name, pluginCtx);
      });

      // Clean up on session exit
      manager.on("session-exit", ({ id }: { id: string }) => {
        pendingRenames.delete(id);
        renamedSessions.delete(id);
        // Keep sessionToName — the mapping should survive for persistence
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
        if (mgr && pendingRenames.size === 0) wireManager(mgr);
      }, 100);
    }
  },

  async destroy() {
    pendingRenames.clear();
    renamedSessions.clear();
    sessionToName.clear();
    ctx = null;
  },
};

export default plugin;
