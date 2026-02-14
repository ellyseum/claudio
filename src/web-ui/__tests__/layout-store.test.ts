import { describe, it, expect, beforeEach } from "vitest";
import { state } from "../src/state/app-state.js";
import { serializeLayout, saveLayout, loadSavedLayout } from "../src/state/layout-store.js";

describe("layout-store", () => {
  beforeEach(() => {
    localStorage.clear();
    state.panes.clear();
    state.rootNode = null;
    state.focusedPaneId = null;
  });

  describe("serializeLayout", () => {
    it("serializes null as terminal", () => {
      expect(serializeLayout(null)).toEqual({ type: "terminal" });
    });

    it("serializes terminal leaf with sessionId", () => {
      state.panes.set(1, { sessionId: "test-session" } as any);
      const result = serializeLayout({ type: "terminal", paneId: 1, element: document.createElement("div") });
      expect(result).toEqual({ type: "terminal", sessionId: "test-session" });
    });

    it("serializes claudio leaf", () => {
      const result = serializeLayout({ type: "claudio", paneId: 1, element: document.createElement("div") });
      expect(result).toEqual({ type: "claudio" });
    });

    it("serializes split with sizes", () => {
      state.panes.set(1, { sessionId: "a" } as any);
      state.panes.set(2, { sessionId: "b" } as any);
      const leftEl = document.createElement("div");
      leftEl.style.flexBasis = "30%";
      const result = serializeLayout({
        type: "split",
        direction: "horizontal",
        children: [
          { type: "terminal", paneId: 1, element: leftEl },
          { type: "terminal", paneId: 2, element: document.createElement("div") },
        ],
        element: document.createElement("div"),
      });
      expect(result.type).toBe("split");
      if (result.type === "split") {
        expect(result.direction).toBe("horizontal");
        expect(result.sizes[0]).toBe(30);
        expect(result.sizes[1]).toBe(70);
      }
    });
  });

  describe("saveLayout / loadSavedLayout", () => {
    it("saves and loads layout", () => {
      state.panes.set(1, { sessionId: "test" } as any);
      state.rootNode = { type: "terminal", paneId: 1, element: document.createElement("div") };
      state.focusedPaneId = 1;
      saveLayout();
      const saved = loadSavedLayout();
      expect(saved).not.toBeNull();
      expect(saved!.layout.type).toBe("terminal");
      expect(saved!.focusedSession).toBe("test");
    });

    it("returns null when nothing saved", () => {
      expect(loadSavedLayout()).toBeNull();
    });
  });
});
