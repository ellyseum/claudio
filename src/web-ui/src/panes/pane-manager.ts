import type { TreeNode, LeafNode, SplitNode } from "../types.js";
import { state, nextPaneId, findPaneIdForSession } from "../state/app-state.js";
import { findNodeByPaneId, findParentNode } from "./split-tree.js";
import { saveLayout } from "../state/layout-store.js";
import { createTerminal } from "../terminal/terminal-factory.js";
import { connectTerminalWs, connectClaudioWs } from "../terminal/terminal-ws.js";
import { updateTabs } from "../ui/tab-bar.js";
import { logConsole } from "../ui/console-panel.js";
import { createSessionApi } from "../api/api-client.js";
import { esc } from "../esc.js";

// ── Refit all terminals ─────────────────────────────────────
export function refitAll(): void {
  for (const [, p] of state.panes) {
    try {
      p.fitAddon.fit();
    } catch {
      // terminal may be disposed
    }
  }
}

// ── Pane status ─────────────────────────────────────────────
export function setPaneStatus(paneId: number, status: "connecting" | "connected" | "disconnected" | "exited"): void {
  const pane = state.panes.get(paneId);
  if (!pane) return;
  pane.status = status;
  const el = pane.el.querySelector(".pane-status");
  if (!el) return;
  const colors: Record<string, string> = {
    connected: "var(--green)",
    disconnected: "var(--red)",
    connecting: "var(--yellow)",
    exited: "var(--red)",
  };
  el.innerHTML = '<span class="sdot" style="background:' + (colors[status] || colors.disconnected) + '"></span>' + status;
}

// ── Focus ───────────────────────────────────────────────────
export function focusPane(paneId: number): void {
  if (state.focusedPaneId === paneId) return;
  for (const [, p] of state.panes) p.el.classList.remove("focused");
  const pane = state.panes.get(paneId);
  if (!pane) return;
  pane.el.classList.add("focused");
  pane.term.focus();
  state.focusedPaneId = paneId;
  updateTabs();
  saveLayout();
}

// ── Create terminal pane ────────────────────────────────────
export function createTerminalPane(sessionId: string, profile: string, parentEl: HTMLElement): number {
  const paneId = nextPaneId();
  const el = document.createElement("div");
  el.className = "pane";
  el.dataset.paneId = String(paneId);

  const header = document.createElement("div");
  header.className = "pane-header";
  header.innerHTML =
    '<span class="pane-title">' + esc(sessionId) + "</span>" +
    '<span class="pane-profile">' + esc(profile || "") + "</span>" +
    '<span class="pane-status"><span class="sdot" style="background:var(--yellow)"></span>connecting</span>' +
    '<button class="pane-close" title="Close pane">&times;</button>';
  header.querySelector(".pane-close")!.addEventListener("click", () => closePane(paneId));
  el.appendChild(header);

  const termContainer = document.createElement("div");
  termContainer.className = "pane-terminal";
  el.appendChild(termContainer);
  parentEl.appendChild(el);

  const { term, fitAddon } = createTerminal(false);
  term.open(termContainer);

  const ws = connectTerminalWs(paneId, sessionId, term, fitAddon, el);

  term.onData((data) => {
    const pane = state.panes.get(paneId);
    if (pane && pane.ws.readyState === WebSocket.OPEN) {
      pane.ws.send(JSON.stringify({ type: "input", data }));
    }
  });

  term.onResize(({ cols, rows }) => {
    const pane = state.panes.get(paneId);
    if (pane && pane.ws.readyState === WebSocket.OPEN) {
      pane.ws.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  });

  el.addEventListener("mousedown", () => focusPane(paneId));
  el.addEventListener("touchstart", () => focusPane(paneId), { passive: true });

  const ro = new ResizeObserver(() => {
    try {
      fitAddon.fit();
    } catch {
      // terminal disposed
    }
  });
  ro.observe(termContainer);

  state.panes.set(paneId, { term, fitAddon, ws, el, status: "connecting", type: "terminal", sessionId, resizeObserver: ro });
  return paneId;
}

// ── Create Claudio pane ─────────────────────────────────────
export function createClaudioPane(parentEl: HTMLElement): number {
  const paneId = nextPaneId();
  const el = document.createElement("div");
  el.className = "pane claudio-pane";
  el.dataset.paneId = String(paneId);

  const header = document.createElement("div");
  header.className = "pane-header";
  header.innerHTML =
    '<span class="pane-title">Claudio REPL</span>' +
    '<span class="pane-status"><span class="sdot" style="background:var(--yellow)"></span>connecting</span>' +
    '<button class="pane-close" title="Close pane">&times;</button>';
  header.querySelector(".pane-close")!.addEventListener("click", () => closePane(paneId));
  el.appendChild(header);

  const termContainer = document.createElement("div");
  termContainer.className = "pane-terminal";
  el.appendChild(termContainer);
  parentEl.appendChild(el);

  const { term, fitAddon } = createTerminal(true);
  term.open(termContainer);

  const ws = connectClaudioWs(paneId, term, fitAddon);

  term.onData((data) => {
    const pane = state.panes.get(paneId);
    if (pane && pane.ws.readyState === WebSocket.OPEN) {
      pane.ws.send(JSON.stringify({ type: "input", data }));
    }
  });

  el.addEventListener("mousedown", () => focusPane(paneId));
  el.addEventListener("touchstart", () => focusPane(paneId), { passive: true });

  const ro = new ResizeObserver(() => {
    try {
      fitAddon.fit();
    } catch {
      // terminal disposed
    }
  });
  ro.observe(termContainer);

  state.panes.set(paneId, { term, fitAddon, ws, el, status: "connecting", type: "claudio", resizeObserver: ro });
  return paneId;
}

// ── Remove pane ─────────────────────────────────────────────
export function removePane(paneId: number): void {
  const pane = state.panes.get(paneId);
  if (!pane) return;
  state.panes.delete(paneId); // Delete first so onclose doesn't trigger reconnect
  if (pane.resizeObserver) pane.resizeObserver.disconnect();
  pane.ws.close();
  pane.term.dispose();
  pane.el.remove();
}

// ── Split focused pane ──────────────────────────────────────
export function splitFocused(direction: "horizontal" | "vertical"): void {
  if (!state.focusedPaneId || !state.rootNode) return;
  const focusedPane = state.panes.get(state.focusedPaneId);
  if (!focusedPane) return;

  const sessionName = "session-" + Date.now();
  state.pendingSplitSessions.add(sessionName);
  createSessionApi(sessionName)
    .then(() => {
      splitNode(state.focusedPaneId!, direction, null, sessionName);
      state.pendingSplitSessions.delete(sessionName);
    })
    .catch(() => {
      state.pendingSplitSessions.delete(sessionName);
      logConsole("error", "Failed to create session for split");
    });
}

// ── Split a specific node ───────────────────────────────────
export function splitNode(
  targetPaneId: number,
  direction: "horizontal" | "vertical",
  callback: ((paneId: number) => void) | null,
  newSessionId: string | null,
  focus = true,
): void {
  const targetNode = findNodeByPaneId(state.rootNode, targetPaneId);
  if (!targetNode) return;
  const pane = state.panes.get(targetPaneId);
  if (!pane) return;

  const container = document.getElementById("pane-container")!;

  const splitContainer = document.createElement("div");
  splitContainer.className = "split-container split-" + direction;

  const existingWrapper = document.createElement("div");
  existingWrapper.className = "split-pane";
  existingWrapper.style.flexBasis = "50%";

  const newWrapper = document.createElement("div");
  newWrapper.className = "split-pane animating-in";
  newWrapper.style.flexBasis = "50%";

  existingWrapper.appendChild(pane.el);

  let newPaneId: number;
  if (newSessionId) {
    newPaneId = createTerminalPane(newSessionId, "", newWrapper);
  } else {
    newPaneId = createClaudioPane(newWrapper);
  }

  const newSplitNode: SplitNode = {
    type: "split",
    direction,
    children: [
      { type: targetNode.type, paneId: targetPaneId, element: existingWrapper } as LeafNode,
      { type: newSessionId ? "terminal" : "claudio", paneId: newPaneId, element: newWrapper } as LeafNode,
    ],
    element: null!,
  };

  // Divider
  const divider = document.createElement("div");
  divider.className = "split-divider split-divider-" + direction + " animating-in";
  divider.addEventListener("mousedown", (e) => {
    e.preventDefault();
    state.isDraggingDivider = true;
    state.dividerSplitNode = newSplitNode;
    state.dividerDirection = direction;
    document.body.classList.add(direction === "horizontal" ? "resizing-split" : "resizing-split-v");
  });

  splitContainer.appendChild(existingWrapper);
  splitContainer.appendChild(divider);
  splitContainer.appendChild(newWrapper);

  if (state.rootNode === targetNode) {
    container.innerHTML = "";
    container.appendChild(splitContainer);
    newSplitNode.element = splitContainer;
    state.rootNode = newSplitNode;
  } else {
    const parentInfo = findParentNode(state.rootNode, targetNode);
    if (parentInfo && parentInfo.parent.type === "split") {
      const parent = parentInfo.parent;
      const oldElement = targetNode.element;
      const oldFlexBasis = (oldElement as HTMLElement).style.flexBasis;
      (oldElement as HTMLElement).innerHTML = "";
      oldElement.appendChild(splitContainer);
      newSplitNode.element = oldElement;
      if (oldFlexBasis) (oldElement as HTMLElement).style.flexBasis = oldFlexBasis;
      parent.children[parentInfo.index] = newSplitNode;
    }
  }

  // Trigger animation
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      newWrapper.classList.remove("animating-in");
      divider.classList.remove("animating-in");
      setTimeout(() => {
        refitAll();
        saveLayout();
      }, 220);
    });
  });

  if (focus) focusPane(newPaneId);
  if (callback) callback(newPaneId);
}

// ── Close pane ──────────────────────────────────────────────
export function closePane(paneId: number): void {
  if (!state.rootNode) return;
  if (state.panes.size <= 1) return;

  const targetNode = findNodeByPaneId(state.rootNode, paneId);
  if (!targetNode) return;
  if (state.rootNode === targetNode) return;

  const parentInfo = findParentNode(state.rootNode, targetNode);
  if (!parentInfo) return;
  const parent = parentInfo.parent;
  if (parent.type !== "split") return;

  const container = document.getElementById("pane-container")!;

  targetNode.element.classList.add("animating-out");

  setTimeout(() => {
    removePane(paneId);

    const siblingIndex = parentInfo.index === 0 ? 1 : 0;
    const sibling = parent.children[siblingIndex];
    const grandparentInfo = findParentNode(state.rootNode, parent);

    if (!grandparentInfo) {
      container.innerHTML = "";
      if (sibling.type === "split") {
        container.appendChild(sibling.element);
      } else {
        const siblingPane = state.panes.get(sibling.paneId);
        if (siblingPane) {
          container.appendChild(siblingPane.el);
          sibling.element = container;
        }
      }
      state.rootNode = sibling;
    } else {
      if (grandparentInfo.parent.type === "split") {
        const parentElement = parent.element;
        (parentElement as HTMLElement).innerHTML = "";
        if (sibling.type === "split") {
          parentElement.appendChild(sibling.element);
        } else {
          const siblingPane = state.panes.get(sibling.paneId);
          if (siblingPane) {
            parentElement.appendChild(siblingPane.el);
            sibling.element = parentElement;
          }
        }
        grandparentInfo.parent.children[grandparentInfo.index] = sibling;
      }
    }

    if (state.focusedPaneId === paneId) {
      const remaining = Array.from(state.panes.keys());
      if (remaining.length > 0) focusPane(remaining[0]);
    }

    refitAll();
    saveLayout();
  }, 200);
}

// ── Ensure a pane exists for a session ──────────────────────
export function ensurePaneForSession(sessionId: string, profile?: string, focus = true): void {
  if (findPaneIdForSession(sessionId)) return;
  if (state.pendingSplitSessions.has(sessionId)) return;

  const container = document.getElementById("pane-container")!;

  if (!state.rootNode) {
    const wrapper = document.createElement("div");
    wrapper.className = "split-pane";
    wrapper.style.flex = "1";
    container.appendChild(wrapper);
    const paneId = createTerminalPane(sessionId, profile || "", wrapper);
    state.rootNode = { type: "terminal", paneId, element: wrapper };
    if (focus) focusPane(paneId);
  } else {
    const targetPaneId = state.focusedPaneId || state.panes.keys().next().value;
    if (targetPaneId != null) {
      splitNode(targetPaneId, "horizontal", null, sessionId, focus);
    }
  }
}

// ── Maximize ────────────────────────────────────────────────
export function toggleMaximize(): void {
  if (!state.focusedPaneId) return;
  const pane = state.panes.get(state.focusedPaneId);
  if (!pane) return;

  state.isMaximized = !state.isMaximized;
  const btn = document.getElementById("maximize-btn");

  if (state.isMaximized) {
    pane.el.classList.add("pane-maximized");
    if (btn) {
      btn.classList.add("active");
      btn.title = "Restore";
    }
  } else {
    pane.el.classList.remove("pane-maximized");
    if (btn) {
      btn.classList.remove("active");
      btn.title = "Maximize focused pane";
    }
  }

  setTimeout(refitAll, 50);
}

// ── Fullscreen ──────────────────────────────────────────────
export function toggleFullscreen(): void {
  if (!state.focusedPaneId) return;
  const pane = state.panes.get(state.focusedPaneId);
  if (!pane) return;
  if (state.isFullscreen) {
    exitFullscreen();
  } else {
    state.isFullscreen = true;
    pane.el.classList.add("pane-fullscreen");
    setTimeout(refitAll, 50);
  }
}

export function exitFullscreen(): void {
  if (!state.isFullscreen) return;
  state.isFullscreen = false;
  for (const [, p] of state.panes) p.el.classList.remove("pane-fullscreen");
  setTimeout(refitAll, 50);
}

// ── Claudio REPL ────────────────────────────────────────────
export function openClaudio(): void {
  for (const [id, p] of state.panes) {
    if (p.type === "claudio") {
      focusPane(id);
      return;
    }
  }

  if (!state.rootNode) {
    const container = document.getElementById("pane-container")!;
    container.innerHTML = "";
    const wrapper = document.createElement("div");
    wrapper.className = "split-pane";
    wrapper.style.flex = "1";
    container.appendChild(wrapper);
    const paneId = createClaudioPane(wrapper);
    state.rootNode = { type: "claudio", paneId, element: wrapper };
    focusPane(paneId);
  } else if (state.focusedPaneId) {
    splitNode(state.focusedPaneId, "horizontal", null, null);
  }
}
