import { state } from "../state/app-state.js";
import { esc } from "../esc.js";
import { refitAll } from "../panes/pane-manager.js";

/** Append a log entry to the console panel. */
export function logConsole(type: string, text: string): void {
  const body = document.getElementById("console-body");
  if (!body) return;
  const entry = document.createElement("div");
  entry.className = "log-entry";
  const now = new Date();
  const time = now.toLocaleTimeString("en-US", { hour12: false });
  const typeClass = type.startsWith("hook")
    ? "hook"
    : type.startsWith("session")
      ? "session"
      : type === "error"
        ? "error"
        : "bus";
  entry.innerHTML =
    '<span class="log-time">' + time + "</span>" +
    '<span class="log-type ' + typeClass + '">' + esc(type) + "</span>" +
    '<span class="log-data">' + esc(text) + "</span>";
  body.appendChild(entry);
  while (body.children.length > 500) body.removeChild(body.firstChild!);
  body.scrollTop = body.scrollHeight;
  state.logCount++;
  const countEl = document.getElementById("console-count");
  if (countEl) countEl.textContent = String(Math.min(state.logCount, 999));
}

/** Toggle the console panel collapsed/expanded. */
export function toggleConsole(): void {
  const panel = document.getElementById("console-panel");
  if (!panel) return;
  panel.classList.toggle("collapsed");
  requestAnimationFrame(refitAll);
}
