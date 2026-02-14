import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { state } from "../src/state/app-state.js";

// Mock pane-manager to avoid DOM side effects
vi.mock("../src/panes/pane-manager.js", () => ({
  setPaneStatus: vi.fn(),
}));

import { connectTerminalWs, connectClaudioWs } from "../src/terminal/terminal-ws.js";
import { setPaneStatus } from "../src/panes/pane-manager.js";

// Mock WebSocket
class MockWebSocket {
  static instances: MockWebSocket[] = [];
  url: string;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: any) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  sent: string[] = [];
  readyState = 1;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }
}

// Mock Terminal
function mockTerminal() {
  return { write: vi.fn() } as any;
}

// Mock FitAddon
function mockFitAddon() {
  return { fit: vi.fn(), proposeDimensions: vi.fn().mockReturnValue({ cols: 80, rows: 24 }) } as any;
}

describe("terminal-ws", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    state.panes.clear();
    state.token = "test-token";
    state.panes.set(1, { ws: null, el: document.createElement("div") } as any);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("connectTerminalWs", () => {
    it("creates WebSocket with correct URL", () => {
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", mockTerminal(), mockFitAddon(), el);
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(MockWebSocket.instances[0].url).toContain("/ws/terminal/session-1");
      expect(MockWebSocket.instances[0].url).toContain("token=test-token");
    });

    it("sets pane status on open", () => {
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", mockTerminal(), mockFitAddon(), el);
      MockWebSocket.instances[0].onopen!({});
      expect(setPaneStatus).toHaveBeenCalledWith(1, "connected");
    });

    it("sends resize on open", () => {
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", mockTerminal(), mockFitAddon(), el);
      MockWebSocket.instances[0].onopen!({});
      expect(MockWebSocket.instances[0].sent).toHaveLength(1);
      const msg = JSON.parse(MockWebSocket.instances[0].sent[0]);
      expect(msg.type).toBe("resize");
      expect(msg.cols).toBe(80);
      expect(msg.rows).toBe(24);
    });

    it("writes output data to terminal", () => {
      const term = mockTerminal();
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", term, mockFitAddon(), el);
      MockWebSocket.instances[0].onmessage!({ data: JSON.stringify({ type: "output", data: "hello" }) });
      expect(term.write).toHaveBeenCalledWith("hello");
    });

    it("writes scrollback data to terminal", () => {
      const term = mockTerminal();
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", term, mockFitAddon(), el);
      MockWebSocket.instances[0].onmessage!({ data: JSON.stringify({ type: "scrollback", data: "history" }) });
      expect(term.write).toHaveBeenCalledWith("history");
    });

    it("handles session-exit message", () => {
      const term = mockTerminal();
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", term, mockFitAddon(), el);
      MockWebSocket.instances[0].onmessage!({ data: JSON.stringify({ type: "session-exit", code: 0 }) });
      expect(el.classList.contains("exited")).toBe(true);
      expect(setPaneStatus).toHaveBeenCalledWith(1, "exited");
    });

    it("reconnects on close when pane still exists", () => {
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", mockTerminal(), mockFitAddon(), el);
      expect(MockWebSocket.instances).toHaveLength(1);
      MockWebSocket.instances[0].onclose!({});
      expect(setPaneStatus).toHaveBeenCalledWith(1, "disconnected");
      vi.advanceTimersByTime(3000);
      expect(MockWebSocket.instances).toHaveLength(2);
    });

    it("does not reconnect after session exit", () => {
      const term = mockTerminal();
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", term, mockFitAddon(), el);
      // Simulate session exit
      MockWebSocket.instances[0].onmessage!({ data: JSON.stringify({ type: "session-exit", code: 0 }) });
      MockWebSocket.instances[0].onclose!({});
      vi.advanceTimersByTime(3000);
      expect(MockWebSocket.instances).toHaveLength(1); // no reconnect
    });

    it("ignores malformed messages", () => {
      const term = mockTerminal();
      const el = document.createElement("div");
      connectTerminalWs(1, "session-1", term, mockFitAddon(), el);
      // Should not throw
      MockWebSocket.instances[0].onmessage!({ data: "not json" });
      expect(term.write).not.toHaveBeenCalled();
    });
  });

  describe("connectClaudioWs", () => {
    it("creates WebSocket with claudio endpoint", () => {
      connectClaudioWs(1, mockTerminal(), mockFitAddon());
      expect(MockWebSocket.instances[0].url).toContain("/ws/claudio");
    });

    it("writes output to terminal", () => {
      const term = mockTerminal();
      connectClaudioWs(1, term, mockFitAddon());
      MockWebSocket.instances[0].onmessage!({ data: JSON.stringify({ type: "output", data: "claudio output" }) });
      expect(term.write).toHaveBeenCalledWith("claudio output");
    });
  });
});
