// ── CSS imports (Vite handles these) ────────────────
import "@xterm/xterm/css/xterm.css";
import "./styles/variables.css";
import "./styles/layout.css";
import "./styles/components.css";

// ── Module imports ──────────────────────────────────
import { state, findPaneIdForSession } from "./state/app-state.js";
import { openIDB, cleanOldScrollback, saveScrollback } from "./state/scrollback-store.js";
import { getTokenFromHash, submitPassword, connect } from "./auth/auth.js";
import { toggleMute } from "./auth/mute.js";
import { createSessionApi } from "./api/api-client.js";
import {
  splitFocused,
  closePane,
  toggleMaximize,
  toggleFullscreen,
  exitFullscreen,
  openClaudio,
  focusPane,
  refitAll,
} from "./panes/pane-manager.js";
import { initDividerDrag } from "./panes/divider-drag.js";
import { hideShortcuts, toggleShortcuts } from "./ui/shortcuts-modal.js";
import { toggleConsole } from "./ui/console-panel.js";
import { showResumePicker } from "./ui/resume-picker.js";
import { initVisibility } from "./notifications/visibility.js";

// ── Keyboard shortcuts ──────────────────────────────
document.addEventListener("keydown", (e) => {
  const tag = ((e.target as HTMLElement) || {}).tagName;
  const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

  // Escape: close modals, exit fullscreen, exit maximize
  if (e.key === "Escape") {
    if (state.shortcutsVisible) { hideShortcuts(); return; }
    if (state.isFullscreen) { exitFullscreen(); return; }
    if (state.isMaximized) { toggleMaximize(); return; }
    return;
  }

  if (!e.ctrlKey) return;

  // Ctrl+1-9: focus pane by tab index
  if (!e.shiftKey && e.key >= "1" && e.key <= "9") {
    e.preventDefault();
    const idx = parseInt(e.key) - 1;
    const ordered: number[] = [];
    for (const s of state.sessions) {
      const pid = findPaneIdForSession(s.id);
      if (pid != null) ordered.push(pid);
    }
    for (const [id, p] of state.panes) {
      if (p.type === "claudio") ordered.push(id);
    }
    if (idx < ordered.length) focusPane(ordered[idx]);
    return;
  }

  if (!e.shiftKey) return;

  switch (e.key) {
    case "H":
      e.preventDefault();
      splitFocused("horizontal");
      break;
    case "V":
      e.preventDefault();
      splitFocused("vertical");
      break;
    case "W":
      e.preventDefault();
      if (state.focusedPaneId && state.panes.size > 1) closePane(state.focusedPaneId);
      break;
    case "M":
      e.preventDefault();
      toggleMaximize();
      break;
    case "C":
      if (!isInput) { e.preventDefault(); openClaudio(); }
      break;
    case "N":
      e.preventDefault();
      createSession();
      break;
    case "F":
      e.preventDefault();
      toggleFullscreen();
      break;
    case "?":
    case "/":
      e.preventDefault();
      toggleShortcuts();
      break;
  }
});

// ── Event delegation for toolbar buttons ────────────
document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;
  const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
  if (!action) return;

  switch (action) {
    case "split-h": splitFocused("horizontal"); break;
    case "split-v": splitFocused("vertical"); break;
    case "maximize": toggleMaximize(); break;
    case "claudio": openClaudio(); break;
    case "mute": toggleMute(); break;
    case "new-session": createSession(); break;
    case "resume": showResumePicker(); break;
    case "toggle-console": toggleConsole(); break;
    case "submit-password": submitPassword(); break;
  }
});

// ── Window resize ───────────────────────────────────
window.addEventListener("resize", () => {
  requestAnimationFrame(refitAll);
});

// ── New session helper ──────────────────────────────
async function createSession(): Promise<void> {
  const id = prompt("Session name:");
  if (!id) return;
  await createSessionApi(id);
}

// ── Scrollback persistence (every 30s) ──────────────
setInterval(() => {
  for (const [, p] of state.panes) {
    if (p.type === "terminal" && p.sessionId && p.term) {
      const buf = p.term.buffer.active;
      const lines: string[] = [];
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      const content = lines.join("\n");
      if (content.trim()) saveScrollback(p.sessionId, content);
    }
  }
}, 30000);

// ── Service Worker registration ─────────────────────
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}

// ── Password input Enter key ────────────────────────
document.getElementById("password-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitPassword();
});

// ── Init ────────────────────────────────────────────
initVisibility();
initDividerDrag();
openIDB().then(() => cleanOldScrollback()).catch(() => {});

state.token = getTokenFromHash() || localStorage.getItem("claudio-token") || "";
if (state.token) {
  connect();
}
