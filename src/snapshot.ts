/**
 * Snapshot — serializes/deserializes Claudio state for hot reload (Layer C).
 *
 * On self-reload, the exiting process saves a snapshot of all sessions,
 * web server config, and CLI flags. The replacement process reads it back,
 * restores everything, and deletes the file.
 */

import { writeFileSync, readFileSync, unlinkSync, renameSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { EventBus } from "./event-bus.js";
import type { SessionManager } from "./session.js";

export const SNAPSHOT_PATH = join(homedir(), ".claudio", "hot-reload-snapshot.json");

export interface ClaudioSnapshot {
  version: 1;
  timestamp: string;
  web: {
    port: number;
    token: string;
  };
  sessions: Array<{
    id: string;
    profile: string;
    cwd: string;
    resumeId: string | undefined;
    conversationName: string | undefined;
    scrollback: string[];
    args: string[];
    isActive: boolean;
  }>;
  activeSessionId: string;
  argv: string[];
  execPath: string;
  cwd: string;
  profile: string;
  identity?: string;
  debug: boolean;
  /** Sessions that were active at snapshot time — hot-reload auto-continues these */
  autoContinueSessions?: string[];
}

export interface SaveExtras {
  profile: string;
  identity?: string;
  debug: boolean;
  autoContinueSessions?: string[];
}

/**
 * Save a snapshot of the current Claudio state to disk.
 * Writes atomically via .tmp → rename.
 */
export async function saveSnapshot(manager: SessionManager, bus: EventBus, extras: SaveExtras): Promise<void> {
  const webUrl = bus.get("web.url") as string | undefined;
  const webToken = bus.get("web.token") as string | undefined;
  const webPort = bus.get("web.port") as number | undefined;

  // Infer port from URL if bus key not set
  let port = webPort ?? 0;
  if (!port && webUrl) {
    try {
      const u = new URL(webUrl);
      port = parseInt(u.port, 10) || (u.protocol === "https:" ? 443 : 80);
    } catch { /* leave 0 */ }
  }

  const sessions: ClaudioSnapshot["sessions"] = [];

  // Save bus state for the active session first (it's on the bus, not in session.state)
  const activeResumeId = bus.get("session.resumeId") as string | undefined;

  // Fallback: load session map for sessions without bus resumeId
  // Look up by conversation name (bus key) which is unique per session
  let sessionMapResumeIds: Record<string, string> = {};
  try {
    const { getSessionMap } = await import("./builtin/auto-rename.js");
    const map = getSessionMap();
    for (const info of manager.list()) {
      // Conversation name is stored per-session on the bus by auto-rename
      const convName = bus.get(`sessions.${info.id}.conversationName`) as string | undefined;
      if (convName && map[convName]?.resumeId) {
        sessionMapResumeIds[info.id] = map[convName].resumeId!;
      }
    }
  } catch { /* auto-rename not available */ }

  for (const info of manager.list()) {
    const session = manager.sessions.get(info.id);
    if (!session || session.exitCode !== undefined) continue;

    const isActive = info.id === manager.activeId;
    const resumeId = (isActive ? activeResumeId : (session.state.get("session.resumeId") as string | undefined))
      ?? sessionMapResumeIds[info.id]; // fallback to session map

    const conversationName = bus.get(`sessions.${info.id}.conversationName`) as string | undefined;

    sessions.push({
      id: info.id,
      profile: session.profile,
      cwd: session.cwd,
      resumeId,
      conversationName,
      scrollback: session.scrollback.slice(-500),
      args: session.args,
      isActive,
    });
  }

  const snapshot: ClaudioSnapshot = {
    version: 1,
    timestamp: new Date().toISOString(),
    web: {
      port,
      token: webToken ?? "",
    },
    sessions,
    activeSessionId: manager.activeId,
    argv: process.argv.slice(1),
    execPath: process.execPath,
    cwd: process.cwd(),
    profile: extras.profile,
    identity: extras.identity,
    debug: extras.debug,
    autoContinueSessions: extras.autoContinueSessions,
  };

  const dir = join(homedir(), ".claudio");
  try { mkdirSync(dir, { recursive: true }); } catch { /* exists */ }

  const tmpPath = SNAPSHOT_PATH + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2));
  renameSync(tmpPath, SNAPSHOT_PATH);
}

/**
 * Load a snapshot from disk. Returns null if missing, corrupt, or wrong version.
 */
export function loadSnapshot(): ClaudioSnapshot | null {
  try {
    const raw = readFileSync(SNAPSHOT_PATH, "utf-8");
    const data = JSON.parse(raw);
    if (data?.version !== 1) return null;
    if (!Array.isArray(data.sessions)) return null;
    return data as ClaudioSnapshot;
  } catch {
    return null;
  }
}

/**
 * Delete the snapshot file if it exists.
 */
export function deleteSnapshot(): void {
  try { unlinkSync(SNAPSHOT_PATH); } catch { /* already gone */ }
}
