import type { TreeNode, SerializedLayout, SavedLayout } from "../types.js";
import { state } from "./app-state.js";

const STORAGE_KEY = "claudio-layout";

/** Serialize the split tree for localStorage persistence. */
export function serializeLayout(node: TreeNode | null): SerializedLayout {
  if (!node) return { type: "terminal" };
  if (node.type === "terminal") {
    return { type: "terminal", sessionId: state.panes.get(node.paneId)?.sessionId };
  }
  if (node.type === "claudio") return { type: "claudio" };
  // split
  const sizes: [number, number] = [50, 50];
  if (node.children?.[0]?.element) {
    const fb = (node.children[0].element as HTMLElement).style.flexBasis;
    if (fb?.endsWith("%")) {
      sizes[0] = parseFloat(fb);
      sizes[1] = 100 - sizes[0];
    }
  }
  return {
    type: "split",
    direction: node.direction,
    sizes,
    children: [serializeLayout(node.children[0]), serializeLayout(node.children[1])],
  };
}

/** Save current layout to localStorage. */
export function saveLayout(): void {
  if (!state.rootNode) return;
  try {
    const focusedSession =
      state.focusedPaneId != null
        ? state.panes.get(state.focusedPaneId)?.sessionId ?? null
        : null;
    const data: SavedLayout = {
      layout: serializeLayout(state.rootNode),
      focusedSession,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  } catch {
    // localStorage full or unavailable
  }
}

/** Load saved layout from localStorage. Returns null if none. */
export function loadSavedLayout(): SavedLayout | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
