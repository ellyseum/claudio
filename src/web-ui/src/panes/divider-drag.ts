import { state } from "../state/app-state.js";
import { refitAll } from "./pane-manager.js";
import { saveLayout } from "../state/layout-store.js";

/** Initialize mouse event listeners for divider dragging. */
export function initDividerDrag(): void {
  document.addEventListener("mousemove", (e) => {
    if (!state.isDraggingDivider || !state.dividerSplitNode || state.dividerSplitNode.type !== "split") return;

    const dir = state.dividerDirection;
    const el = state.dividerSplitNode.element;
    if (!el || !dir) return;
    const rect = el.getBoundingClientRect();

    const currentPos = dir === "horizontal" ? e.clientX : e.clientY;
    const containerSize = dir === "horizontal" ? rect.width : rect.height;
    const containerStart = dir === "horizontal" ? rect.left : rect.top;

    let newRatio = (currentPos - containerStart) / containerSize;
    newRatio = Math.max(0.1, Math.min(0.9, newRatio));

    const firstChild = state.dividerSplitNode.children[0].element as HTMLElement;
    const secondChild = state.dividerSplitNode.children[1].element as HTMLElement;
    firstChild.style.flexBasis = newRatio * 100 + "%";
    secondChild.style.flexBasis = (1 - newRatio) * 100 + "%";

    refitAll();
  });

  document.addEventListener("mouseup", () => {
    if (state.isDraggingDivider) {
      state.isDraggingDivider = false;
      state.dividerSplitNode = null;
      state.dividerDirection = null;
      document.body.classList.remove("resizing-split", "resizing-split-v");
      refitAll();
      saveLayout();
    }
  });
}
