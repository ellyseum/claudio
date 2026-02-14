import { describe, it, expect, vi, beforeEach } from "vitest";
import { state } from "../src/state/app-state.js";

// Mock pane-manager
vi.mock("../src/panes/pane-manager.js", () => ({
  focusPane: vi.fn(),
}));

import { incrementUnread, clearUnread, sendNotification } from "../src/notifications/notifications.js";

describe("notifications", () => {
  beforeEach(() => {
    state.isPageVisible = false;
    state.isMuted = false;
    state.unreadCount = 0;
    document.title = "Claudio";
    // Mock navigator badge API
    (navigator as any).setAppBadge = vi.fn();
    (navigator as any).clearAppBadge = vi.fn();
  });

  describe("incrementUnread", () => {
    it("increments count and updates title when page hidden", () => {
      incrementUnread();
      expect(state.unreadCount).toBe(1);
      expect(document.title).toBe("(1) Claudio");
    });

    it("does nothing when page is visible", () => {
      state.isPageVisible = true;
      incrementUnread();
      expect(state.unreadCount).toBe(0);
      expect(document.title).toBe("Claudio");
    });

    it("increments multiple times", () => {
      incrementUnread();
      incrementUnread();
      incrementUnread();
      expect(state.unreadCount).toBe(3);
      expect(document.title).toBe("(3) Claudio");
    });
  });

  describe("clearUnread", () => {
    it("resets count and title", () => {
      state.unreadCount = 5;
      document.title = "(5) Claudio";
      clearUnread();
      expect(state.unreadCount).toBe(0);
      expect(document.title).toBe("Claudio");
    });
  });

  describe("sendNotification", () => {
    it("does nothing when page is visible", () => {
      state.isPageVisible = true;
      sendNotification("Test", "body");
      expect(state.unreadCount).toBe(0);
    });

    it("does nothing when muted", () => {
      state.isMuted = true;
      sendNotification("Test", "body");
      expect(state.unreadCount).toBe(0);
    });

    it("increments unread when page hidden and not muted", () => {
      sendNotification("Test", "body");
      expect(state.unreadCount).toBe(1);
    });
  });
});
