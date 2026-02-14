import type { TreeNode, PaneState, SessionInfo } from "../types.js";

// ── Central state — replaces 27 module-level globals ────────

export const state = {
  token: "",
  sessions: [] as SessionInfo[],
  eventsWs: null as WebSocket | null,
  logCount: 0,

  // Split tree
  rootNode: null as TreeNode | null,
  focusedPaneId: null as number | null,
  isMaximized: false,
  nextPaneId: 1,

  // Pane registry: paneId → PaneState
  panes: new Map<number, PaneState>(),

  // Prevents double-pane from WS race when splitFocused creates a session
  pendingSplitSessions: new Set<string>(),

  // Divider drag
  isDraggingDivider: false,
  dividerSplitNode: null as TreeNode | null,
  dividerDirection: null as "horizontal" | "vertical" | null,

  // Page visibility + notifications
  isPageVisible: true,
  unreadCount: 0,
  isMuted: localStorage.getItem("claudio-muted") === "true",
  audioCtx: null as AudioContext | null,
  wakeLock: null as WakeLockSentinel | null,
  isFullscreen: false,

  // Modals
  shortcutsVisible: false,

  // Resume picker
  resumeData: [] as import("../types.js").ResumeSession[],
  resumeSelectedIdx: -1,
};

/** Allocate a new pane ID. */
export function nextPaneId(): number {
  return state.nextPaneId++;
}

/** Find a pane ID by session ID. */
export function findPaneIdForSession(sessionId: string): number | null {
  for (const [id, p] of state.panes) {
    if (p.type === "terminal" && p.sessionId === sessionId) return id;
  }
  return null;
}

/** Check if any session is still active (not exited). */
export function hasActiveSession(): boolean {
  for (const s of state.sessions) {
    if (!s.exited) return true;
  }
  return false;
}
