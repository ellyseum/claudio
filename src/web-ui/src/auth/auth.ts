import type { SerializedLayout, TreeNode, SplitNode, SessionInfo } from "../types.js";
import { state, findPaneIdForSession } from "../state/app-state.js";
import { login, fetchSessions, AuthError } from "../api/api-client.js";
import { connectEvents } from "../events/events-ws.js";
import { requestNotificationPermission } from "../notifications/notifications.js";
import { acquireWakeLock } from "../notifications/visibility.js";
import { updateMuteButton } from "./mute.js";
import { logConsole } from "../ui/console-panel.js";
import { updateTabs } from "../ui/tab-bar.js";
import { loadSavedLayout } from "../state/layout-store.js";
import {
  createTerminalPane,
  createClaudioPane,
  focusPane,
  ensurePaneForSession,
  setPaneStatus,
} from "../panes/pane-manager.js";

/** Extract token from URL hash (e.g. #token=xxx). */
export function getTokenFromHash(): string {
  const hash = location.hash.slice(1);
  return new URLSearchParams(hash).get("token") || "";
}

/** Handle password submission. */
export async function submitPassword(): Promise<void> {
  const input = document.getElementById("password-input") as HTMLInputElement;
  const pw = input.value.trim();
  if (!pw) return;
  const errEl = document.getElementById("auth-error")!;
  errEl.textContent = "";
  try {
    state.token = await login(pw);
    localStorage.setItem("claudio-token", state.token);
    history.replaceState(null, "", location.pathname);
    connect();
  } catch (err) {
    errEl.textContent = err instanceof Error ? err.message : "Connection failed";
  }
}

/** Post-auth connection flow: show app, connect WS, init layout. */
export async function connect(): Promise<void> {
  document.getElementById("auth-overlay")!.classList.add("hidden");
  document.getElementById("app")!.classList.remove("hidden");
  requestNotificationPermission();
  updateMuteButton();
  connectEvents();
  await initLayout();
  acquireWakeLock();
}

/** Fetch sessions, restore layout, wire up panes. */
async function initLayout(): Promise<void> {
  try {
    state.sessions = await fetchSessions();
  } catch (err) {
    if (err instanceof AuthError) {
      document.getElementById("app")!.classList.add("hidden");
      document.getElementById("auth-overlay")!.classList.remove("hidden");
      document.getElementById("auth-error")!.textContent = "Session expired — please log in again";
      return;
    }
    logConsole("error", "Failed to fetch sessions");
    return;
  }

  const container = document.getElementById("pane-container")!;
  const liveSessions = new Map(state.sessions.filter((s) => !s.exited).map((s) => [s.id, s]));
  const restoredSessions = new Set<string>();

  // Try restoring saved layout
  try {
    const saved = loadSavedLayout();
    if (saved?.layout) {
      state.rootNode = restoreLayout(saved.layout, container, liveSessions, restoredSessions);
      if (saved.focusedSession) {
        const pid = findPaneIdForSession(saved.focusedSession);
        if (pid != null) focusPane(pid);
      }
    }
  } catch {
    // corrupt layout — skip
  }

  // Create panes for any live sessions not in the restored layout
  for (const s of state.sessions) {
    if (!s.exited && !restoredSessions.has(s.id) && !findPaneIdForSession(s.id)) {
      ensurePaneForSession(s.id, s.profile);
    }
  }

  // Mark exited sessions
  for (const s of state.sessions) {
    if (s.exited) {
      const pid = findPaneIdForSession(s.id);
      if (pid != null) {
        const pane = state.panes.get(pid);
        if (pane) pane.el.classList.add("exited");
        setPaneStatus(pid, "exited");
      }
    }
  }

  updateTabs();

  // Auto-focus first pane
  if (state.focusedPaneId == null && state.panes.size > 0) {
    focusPane(state.panes.keys().next().value!);
  }
}

/** Recursively restore a serialized layout tree. */
function restoreLayout(
  layout: SerializedLayout,
  parentEl: HTMLElement,
  liveSessions: Map<string, SessionInfo>,
  restoredSessions: Set<string>,
): TreeNode | null {
  if (!layout) return null;

  if (layout.type === "terminal") {
    const sessionId = layout.sessionId;
    if (!sessionId || !liveSessions.has(sessionId)) return null;
    const session = liveSessions.get(sessionId)!;
    const paneId = createTerminalPane(sessionId, session.profile || "", parentEl);
    restoredSessions.add(sessionId);
    return { type: "terminal", paneId, element: parentEl };
  }

  if (layout.type === "claudio") {
    const paneId = createClaudioPane(parentEl);
    return { type: "claudio", paneId, element: parentEl };
  }

  if (layout.type === "split") {
    const splitContainer = document.createElement("div");
    splitContainer.className = "split-container split-" + layout.direction;

    const firstWrapper = document.createElement("div");
    firstWrapper.className = "split-pane";
    firstWrapper.style.flexBasis = layout.sizes[0] + "%";

    const divider = document.createElement("div");
    divider.className = "split-divider split-divider-" + layout.direction;

    const secondWrapper = document.createElement("div");
    secondWrapper.className = "split-pane";
    secondWrapper.style.flexBasis = layout.sizes[1] + "%";

    splitContainer.appendChild(firstWrapper);
    splitContainer.appendChild(divider);
    splitContainer.appendChild(secondWrapper);
    parentEl.appendChild(splitContainer);

    const first = restoreLayout(layout.children[0], firstWrapper, liveSessions, restoredSessions);
    const second = restoreLayout(layout.children[1], secondWrapper, liveSessions, restoredSessions);

    if (!first && !second) return null;
    if (!first) return second;
    if (!second) return first;

    const splitNode: SplitNode = {
      type: "split",
      direction: layout.direction,
      children: [first, second],
      element: splitContainer,
    };

    divider.addEventListener("mousedown", (e) => {
      e.preventDefault();
      state.isDraggingDivider = true;
      state.dividerSplitNode = splitNode;
      state.dividerDirection = layout.direction;
      document.body.classList.add(layout.direction === "horizontal" ? "resizing-split" : "resizing-split-v");
    });

    return splitNode;
  }

  return null;
}
