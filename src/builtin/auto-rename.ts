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

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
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
  session.pty.write(`/rename ${name}\n`);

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
}

/** Wire session state watching — rename when first mode line arrives */
function watchForReady(session: Session, name: string, pluginCtx: PluginContext): void {
  pendingRenames.set(session.id, name);

  // Listen for session-parser publishing state (means Claude is initialized)
  const busKey = `sessions.${session.id}.state`;
  const checkReady = () => {
    const state = pluginCtx.bus.get(busKey) as Record<string, unknown> | undefined;
    if (!state) return;

    // Mode line detected = Claude is idle and accepting input
    if (state.mode) {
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

  // Safety timeout — if session-parser doesn't fire within 15s, try anyway
  setTimeout(() => {
    if (pendingRenames.has(session.id)) {
      doRename(session, name, pluginCtx);
    }
  }, 15000);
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
          const name = `${prefix}-${pluginCtx.profile}`;
          watchForReady(session, name, pluginCtx);
        } else if (isResumeSession(session)) {
          // On resume, re-establish the session→name mapping from the session map
          // so resumeId updates get persisted correctly
          const existing = getByProfile(session.profile);
          if (existing) {
            sessionToName.set(session.id, existing.name);
          }
        }
      }

      // Wire future sessions
      manager.on("session-created", (session: Session) => {
        if (isResumeSession(session)) {
          // On resume, re-establish mapping
          const existing = getByProfile(session.profile);
          if (existing) {
            sessionToName.set(session.id, existing.name);
          }
          return;
        }
        const name = `${prefix}-${pluginCtx.profile}`;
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
