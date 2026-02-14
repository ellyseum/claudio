import { state } from "../state/app-state.js";

const SHORTCUTS: [string, string][] = [
  ["Ctrl + 1-9", "Focus pane by tab index"],
  ["Ctrl + Shift + H", "Split horizontally"],
  ["Ctrl + Shift + V", "Split vertically"],
  ["Ctrl + Shift + W", "Close focused pane"],
  ["Ctrl + Shift + M", "Maximize / restore"],
  ["Ctrl + Shift + F", "Fullscreen / exit"],
  ["Ctrl + Shift + C", "Open Claudio REPL"],
  ["Ctrl + Shift + N", "New session"],
  ["Ctrl + Shift + ?", "This help"],
  ["Escape", "Exit fullscreen / maximize / close modal"],
];

export function toggleShortcuts(): void {
  if (state.shortcutsVisible) {
    hideShortcuts();
  } else {
    showShortcuts();
  }
}

export function showShortcuts(): void {
  if (document.getElementById("shortcuts-overlay")) return;
  state.shortcutsVisible = true;
  const overlay = document.createElement("div");
  overlay.id = "shortcuts-overlay";
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) hideShortcuts();
  });
  const modal = document.createElement("div");
  modal.id = "shortcuts-modal";
  modal.innerHTML =
    "<h3>Keyboard Shortcuts</h3>" +
    SHORTCUTS.map(
      ([keys, desc]) =>
        '<div class="shortcut-row"><span class="desc">' + desc + '</span><span class="keys">' + keys + "</span></div>",
    ).join("");
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
}

export function hideShortcuts(): void {
  const overlay = document.getElementById("shortcuts-overlay");
  if (overlay) overlay.remove();
  state.shortcutsVisible = false;
}
