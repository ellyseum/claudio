import { state, findPaneIdForSession } from "../state/app-state.js";
import { focusPane } from "../panes/pane-manager.js";

const ORIGINAL_TITLE = "Claudio";
let notificationPermission = typeof Notification !== "undefined" ? Notification.permission : "denied";

/** Increment unread badge when page is hidden. */
export function incrementUnread(): void {
  if (state.isPageVisible) return;
  state.unreadCount++;
  document.title = "(" + state.unreadCount + ") " + ORIGINAL_TITLE;
  if (navigator.setAppBadge) {
    try {
      navigator.setAppBadge(state.unreadCount);
    } catch {
      // badge API not available
    }
  }
}

/** Clear unread badge. */
export function clearUnread(): void {
  state.unreadCount = 0;
  document.title = ORIGINAL_TITLE;
  if (navigator.clearAppBadge) {
    try {
      navigator.clearAppBadge();
    } catch {
      // badge API not available
    }
  }
}

/** Request notification permission (once). */
export function requestNotificationPermission(): void {
  if (typeof Notification === "undefined" || notificationPermission === "granted" || notificationPermission === "denied") return;
  Notification.requestPermission().then((p) => {
    notificationPermission = p;
  });
}

/** Send a browser notification if the page is hidden and not muted. */
export function sendNotification(title: string, body: string, tag?: string, sessionId?: string): void {
  if (state.isPageVisible || state.isMuted) return;
  incrementUnread();
  if (notificationPermission !== "granted") return;
  try {
    const n = new Notification(title, {
      body,
      tag: tag || "claudio-default",
      icon:
        "data:image/svg+xml," +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="%230d1117"/><text x="32" y="44" text-anchor="middle" font-size="36" fill="%2358a6ff" font-family="monospace">C</text></svg>',
        ),
      silent: true,
    });
    n.onclick = () => {
      window.focus();
      if (sessionId) {
        const pid = findPaneIdForSession(sessionId);
        if (pid != null) focusPane(pid);
      }
      n.close();
    };
  } catch {
    // notification failed
  }
}
