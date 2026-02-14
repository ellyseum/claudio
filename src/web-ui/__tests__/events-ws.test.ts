import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { state } from "../src/state/app-state.js";

// Mock all side-effect modules
vi.mock("../src/panes/pane-manager.js", () => ({
  setPaneStatus: vi.fn(),
  ensurePaneForSession: vi.fn(),
}));
vi.mock("../src/ui/tab-bar.js", () => ({
  updateTabs: vi.fn(),
}));
vi.mock("../src/ui/console-panel.js", () => ({
  logConsole: vi.fn(),
}));
vi.mock("../src/notifications/sounds.js", () => ({
  soundSuccess: vi.fn(),
  soundError: vi.fn(),
  soundAttention: vi.fn(),
  soundSessionExit: vi.fn(),
}));
vi.mock("../src/notifications/notifications.js", () => ({
  sendNotification: vi.fn(),
}));
vi.mock("../src/notifications/visibility.js", () => ({
  acquireWakeLock: vi.fn(),
  releaseWakeLock: vi.fn(),
}));

import { connectEvents } from "../src/events/events-ws.js";
import { logConsole } from "../src/ui/console-panel.js";
import { updateTabs } from "../src/ui/tab-bar.js";
import { ensurePaneForSession } from "../src/panes/pane-manager.js";
import { soundSuccess, soundError, soundAttention, soundSessionExit } from "../src/notifications/sounds.js";
import { acquireWakeLock, releaseWakeLock } from "../src/notifications/visibility.js";

// Mock WebSocket
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send() {}
  close() {}
}

describe("events-ws", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    state.token = "test-token";
    state.panes.clear();
    state.sessions = [];
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("connects to events endpoint", () => {
    connectEvents();
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].url).toContain("/ws/events");
  });

  it("handles sessions message — creates panes for new sessions", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({
        type: "sessions",
        list: [{ id: "s1", exited: false }],
      }),
    });
    expect(ensurePaneForSession).toHaveBeenCalled();
    expect(updateTabs).toHaveBeenCalled();
  });

  it("handles hook message — logs it", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({ type: "hook", event: "PreToolUse", tool: "Read", session: "s1" }),
    });
    expect(logConsole).toHaveBeenCalledWith("hook", expect.stringContaining("PreToolUse"));
  });

  it("handles hook Notification — plays attention sound", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({ type: "hook", event: "Notification", session: "s1" }),
    });
    expect(soundAttention).toHaveBeenCalled();
  });

  it("handles session.created — plays success sound", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({ type: "session.created", id: "s1", profile: "default" }),
    });
    expect(soundSuccess).toHaveBeenCalled();
    expect(acquireWakeLock).toHaveBeenCalled();
  });

  it("handles session.exited — plays exit sound", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({ type: "session.exited", id: "s1", code: 0 }),
    });
    expect(soundSessionExit).toHaveBeenCalled();
  });

  it("handles bus message — logs changes", () => {
    connectEvents();
    const ws = MockWebSocket.instances[0];
    ws.onmessage!({
      data: JSON.stringify({ type: "bus", changes: { "status.model": "opus" } }),
    });
    expect(logConsole).toHaveBeenCalledWith("bus", expect.stringContaining("status.model"));
  });

  it("reconnects on close", () => {
    connectEvents();
    expect(MockWebSocket.instances).toHaveLength(1);
    MockWebSocket.instances[0].onclose!({});
    expect(soundError).toHaveBeenCalled();
    vi.advanceTimersByTime(3000);
    expect(MockWebSocket.instances).toHaveLength(2);
  });
});
