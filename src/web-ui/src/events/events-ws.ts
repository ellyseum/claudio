import type { EventWsMsg } from "../types.js";
import { state, findPaneIdForSession, hasActiveSession } from "../state/app-state.js";
import { setPaneStatus, ensurePaneForSession, closePane } from "../panes/pane-manager.js";
import { updateTabs } from "../ui/tab-bar.js";
import { logConsole } from "../ui/console-panel.js";
import { soundSuccess, soundError, soundAttention, soundSessionExit } from "../notifications/sounds.js";
import { sendNotification } from "../notifications/notifications.js";
import { acquireWakeLock, releaseWakeLock } from "../notifications/visibility.js";

/** Connect the events WebSocket. Auto-reconnects on close. */
export function connectEvents(): void {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(proto + "//" + location.host + "/ws/events?token=" + state.token);
  state.eventsWs = ws;

  ws.onmessage = (e) => {
    try {
      const msg: EventWsMsg = JSON.parse(e.data);
      handleEventMessage(msg);
    } catch {
      // ignore malformed
    }
  };

  ws.onclose = () => {
    logConsole("error", "events WS disconnected, reconnecting...");
    soundError();
    sendNotification("Claudio", "Connection lost — reconnecting...", "ws-disconnect");
    setTimeout(connectEvents, 3000);
  };
}

function handleEventMessage(msg: EventWsMsg): void {
  switch (msg.type) {
    case "sessions":
      state.sessions = msg.list;
      // Create panes for new sessions that don't have one (don't steal focus)
      for (const s of msg.list) {
        if (!findPaneIdForSession(s.id) && !s.exited) {
          ensurePaneForSession(s.id, s.profile, false);
        }
      }
      // Mark exited panes
      for (const s of msg.list) {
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
      break;

    case "hook": {
      const tool = msg.tool ? ": " + msg.tool : "";
      logConsole("hook", msg.event + tool + " [" + (msg.session || "?") + "]");
      if (msg.event === "Notification") {
        soundAttention();
        sendNotification("Claudio", "Notification from " + (msg.session || "agent"), "hook-" + msg.session, msg.session);
      }
      break;
    }

    case "bus":
      if (msg.changes) {
        for (const [key, value] of Object.entries(msg.changes)) {
          const display = typeof value === "object" ? JSON.stringify(value) : String(value);
          logConsole("bus", key + " = " + display);
        }
      }
      break;

    case "session.created":
      logConsole("session", "created: " + msg.id + " [" + msg.profile + "]");
      soundSuccess();
      acquireWakeLock();
      break;

    case "session.exited": {
      logConsole("session", "exited: " + msg.id + " (code " + msg.code + ")");
      soundSessionExit();
      sendNotification("Session Exited", msg.id + " exited (code " + msg.code + ")", "exit-" + msg.id, msg.id);
      // Close the pane for the exited session (after a brief delay for the exit message to show)
      setTimeout(() => {
        const paneId = findPaneIdForSession(msg.id);
        if (paneId != null) {
          if (state.panes.size > 1) {
            closePane(paneId);
          } else {
            // Last pane — can't close, just mark as exited
            setPaneStatus(paneId, "exited");
            const pane = state.panes.get(paneId);
            if (pane) pane.el.classList.add("exited");
          }
        }
        // Remove from session list
        state.sessions = state.sessions.filter(s => s.id !== msg.id);
        updateTabs();
      }, 1500);
      if (!hasActiveSession()) releaseWakeLock();
      break;
    }

    case "session.switched":
      logConsole("session", "local switch: " + msg.from + " -> " + msg.to);
      break;

    case "reload":
      logConsole("session", "Hot reload: refreshing...");
      setTimeout(() => location.reload(), 300);
      break;
  }
}
