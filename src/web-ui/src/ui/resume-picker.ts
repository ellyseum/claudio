import type { ResumeSession } from "../types.js";
import { state } from "../state/app-state.js";
import { fetchClaudeSessions, createSessionApi } from "../api/api-client.js";
import { logConsole } from "./console-panel.js";
import { timeAgo, formatSize } from "../format.js";
import { esc } from "../esc.js";

/** Show/toggle the resume session picker modal. */
export async function showResumePicker(): Promise<void> {
  const existing = document.getElementById("resume-overlay");
  if (existing) {
    closeResumePicker();
    return;
  }

  let data: ResumeSession[];
  try {
    data = await fetchClaudeSessions();
  } catch {
    logConsole("error", "Failed to fetch Claude sessions");
    return;
  }

  state.resumeData = data;
  state.resumeSelectedIdx = data.length > 0 ? 0 : -1;

  // Build modal
  const overlay = document.createElement("div");
  overlay.id = "resume-overlay";
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) closeResumePicker();
  });

  const modal = document.createElement("div");
  modal.id = "resume-modal";

  const header = document.createElement("div");
  header.id = "resume-modal-header";
  header.innerHTML = '<h3>Resume Session</h3><button class="close-modal">&times;</button>';
  header.querySelector(".close-modal")!.addEventListener("click", closeResumePicker);
  modal.appendChild(header);

  const search = document.createElement("input");
  search.id = "resume-search";
  search.type = "text";
  search.placeholder = "Filter sessions...";
  search.addEventListener("input", () => filterResumeSessions(search.value));
  modal.appendChild(search);

  const list = document.createElement("div");
  list.id = "resume-list";
  modal.appendChild(list);

  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  renderResumeSessions(data);
  search.focus();

  // Keyboard navigation
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      closeResumePicker();
      return;
    }
    const visible = getVisibleResumeItems();
    if (!visible.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      state.resumeSelectedIdx = Math.min(state.resumeSelectedIdx + 1, visible.length - 1);
      highlightResumeItem(visible);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      state.resumeSelectedIdx = Math.max(state.resumeSelectedIdx - 1, 0);
      highlightResumeItem(visible);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (state.resumeSelectedIdx >= 0 && state.resumeSelectedIdx < visible.length) {
        const item = visible[state.resumeSelectedIdx];
        const sessionId = item.dataset.sessionId!;
        const slug = item.dataset.slug || undefined;
        closeResumePicker();
        doResumeSession(sessionId, slug);
      }
    }
  };
  document.addEventListener("keydown", onKeyDown);
  (overlay as any)._keyHandler = onKeyDown;
}

function getVisibleResumeItems(): HTMLElement[] {
  const list = document.getElementById("resume-list");
  if (!list) return [];
  return Array.from(list.querySelectorAll<HTMLElement>(".resume-item:not(.hidden)"));
}

function highlightResumeItem(visible?: HTMLElement[]): void {
  if (!visible) visible = getVisibleResumeItems();
  visible.forEach((el, i) => el.classList.toggle("selected", i === state.resumeSelectedIdx));
  if (visible[state.resumeSelectedIdx]) {
    visible[state.resumeSelectedIdx].scrollIntoView({ block: "nearest" });
  }
}

function renderResumeSessions(data: ResumeSession[]): void {
  const list = document.getElementById("resume-list");
  if (!list) return;
  list.innerHTML = "";

  if (data.length === 0) {
    list.innerHTML = '<div id="resume-empty">No resumable sessions found</div>';
    return;
  }

  data.forEach((s, i) => {
    const item = document.createElement("div");
    item.className = "resume-item" + (i === 0 ? " selected" : "");
    item.dataset.sessionId = s.sessionId;
    item.dataset.slug = s.slug || "";
    item.dataset.searchText = ((s.title || "") + " " + (s.slug || "") + " " + (s.gitBranch || "")).toLowerCase();

    const title = document.createElement("div");
    title.className = "resume-item-title";
    title.textContent = s.title || s.slug || s.sessionId.slice(0, 12);
    item.appendChild(title);

    const meta = document.createElement("div");
    meta.className = "resume-item-meta";
    const parts: string[] = [];
    parts.push("<span>" + timeAgo(s.lastActivity) + "</span>");
    if (s.gitBranch) parts.push('<span class="branch">' + esc(s.gitBranch) + "</span>");
    parts.push("<span>" + s.messageCount + " msgs</span>");
    parts.push("<span>" + formatSize(s.sizeBytes) + "</span>");
    if (s.slug) parts.push("<span>" + esc(s.slug) + "</span>");
    meta.innerHTML = parts.join("");
    item.appendChild(meta);

    item.addEventListener("click", () => {
      closeResumePicker();
      doResumeSession(s.sessionId, s.slug);
    });
    item.addEventListener("mouseenter", () => {
      state.resumeSelectedIdx = i;
      list.querySelectorAll(".resume-item").forEach((el, j) => el.classList.toggle("selected", j === i));
    });

    list.appendChild(item);
  });
}

function filterResumeSessions(query: string): void {
  const list = document.getElementById("resume-list");
  if (!list) return;
  const q = query.toLowerCase().trim();
  const items = list.querySelectorAll<HTMLElement>(".resume-item");
  let firstVisible = -1;
  items.forEach((el, i) => {
    const match = !q || (el.dataset.searchText || "").includes(q);
    el.classList.toggle("hidden", !match);
    if (match && firstVisible < 0) firstVisible = i;
  });
  state.resumeSelectedIdx = firstVisible >= 0 ? firstVisible : -1;
  highlightResumeItem();
}

export function closeResumePicker(): void {
  const overlay = document.getElementById("resume-overlay");
  if (overlay) {
    const handler = (overlay as any)._keyHandler;
    if (handler) document.removeEventListener("keydown", handler);
    overlay.remove();
  }
  state.resumeData = [];
  state.resumeSelectedIdx = -1;
}

async function doResumeSession(sessionId: string, slug?: string): Promise<void> {
  const id = slug || "resumed-" + sessionId.slice(0, 8);
  try {
    await createSessionApi(id, sessionId);
    logConsole("session", "Resuming: " + id + " (" + sessionId.slice(0, 8) + ")");
  } catch {
    logConsole("error", "Failed to resume session");
  }
}
