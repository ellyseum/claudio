import { state, findPaneIdForSession } from "../state/app-state.js";
import { focusPane, ensurePaneForSession, closePane } from "../panes/pane-manager.js";
import { killSessionApi } from "../api/api-client.js";
import { logConsole } from "./console-panel.js";
import { esc } from "../esc.js";

/** Re-render the tab bar from current state. */
export function updateTabs(): void {
  const tabsEl = document.getElementById("tabs");
  if (!tabsEl) return;
  tabsEl.innerHTML = "";

  // Session tabs
  for (const s of state.sessions) {
    const paneId = findPaneIdForSession(s.id);
    const tab = document.createElement("div");
    const cls = "tab" + (paneId === state.focusedPaneId ? " focused" : "") + (s.exited ? " exited" : "");
    tab.className = cls;
    tab.innerHTML =
      '<span class="dot"></span>' +
      "<span>" + esc(s.id) + "</span>" +
      '<button class="close-btn" title="Kill session">&times;</button>';
    tab.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).closest(".close-btn")) {
        killSession(s.id);
        return;
      }
      if (s.exited) return;
      if (paneId != null) {
        focusPane(paneId);
        return;
      }
      ensurePaneForSession(s.id, s.profile);
    });
    tabsEl.appendChild(tab);
  }

  // Claudio tab (if open)
  for (const [id, p] of state.panes) {
    if (p.type === "claudio") {
      const tab = document.createElement("div");
      tab.className = "tab claudio-tab" + (id === state.focusedPaneId ? " focused" : "");
      tab.innerHTML =
        '<span class="dot"></span>' +
        "<span>Claudio</span>" +
        '<button class="close-btn" title="Close REPL">&times;</button>';
      tab.addEventListener("click", (e) => {
        if ((e.target as HTMLElement).closest(".close-btn")) {
          closePane(id);
          return;
        }
        focusPane(id);
      });
      tabsEl.appendChild(tab);
    }
  }
}

async function killSession(id: string): Promise<void> {
  if (!confirm('Kill session "' + id + '"?')) return;
  try {
    await killSessionApi(id);
    // Server now kills + removes. Close the pane on our side.
    const paneId = findPaneIdForSession(id);
    if (paneId != null && state.panes.size > 1) {
      closePane(paneId);
    }
    // Remove from local session list
    state.sessions = state.sessions.filter(s => s.id !== id);
    updateTabs();
  } catch {
    logConsole("error", "Failed to kill session");
  }
}
