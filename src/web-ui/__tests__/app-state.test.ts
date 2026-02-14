import { describe, it, expect, beforeEach } from "vitest";
import { state, nextPaneId, findPaneIdForSession, hasActiveSession } from "../src/state/app-state.js";

describe("app-state", () => {
  beforeEach(() => {
    state.panes.clear();
    state.sessions = [];
    state.nextPaneId = 1;
    state.focusedPaneId = null;
    state.rootNode = null;
  });

  describe("nextPaneId", () => {
    it("increments on each call", () => {
      expect(nextPaneId()).toBe(1);
      expect(nextPaneId()).toBe(2);
      expect(nextPaneId()).toBe(3);
    });
  });

  describe("findPaneIdForSession", () => {
    it("returns null when no panes exist", () => {
      expect(findPaneIdForSession("test")).toBeNull();
    });

    it("finds pane by session id", () => {
      state.panes.set(5, { type: "terminal", sessionId: "my-session" } as any);
      expect(findPaneIdForSession("my-session")).toBe(5);
    });

    it("ignores claudio panes", () => {
      state.panes.set(1, { type: "claudio" } as any);
      expect(findPaneIdForSession("test")).toBeNull();
    });

    it("returns null for non-matching session", () => {
      state.panes.set(1, { type: "terminal", sessionId: "other" } as any);
      expect(findPaneIdForSession("test")).toBeNull();
    });

    it("returns first matching pane", () => {
      state.panes.set(1, { type: "terminal", sessionId: "a" } as any);
      state.panes.set(2, { type: "terminal", sessionId: "b" } as any);
      expect(findPaneIdForSession("b")).toBe(2);
    });
  });

  describe("hasActiveSession", () => {
    it("returns false with no sessions", () => {
      expect(hasActiveSession()).toBe(false);
    });

    it("returns true with active session", () => {
      state.sessions = [{ id: "s1", exited: false }];
      expect(hasActiveSession()).toBe(true);
    });

    it("returns false when all exited", () => {
      state.sessions = [{ id: "s1", exited: true }, { id: "s2", exited: true }];
      expect(hasActiveSession()).toBe(false);
    });

    it("returns true when at least one active", () => {
      state.sessions = [{ id: "s1", exited: true }, { id: "s2", exited: false }];
      expect(hasActiveSession()).toBe(true);
    });
  });
});
