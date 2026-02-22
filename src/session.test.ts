import { describe, it, expect, vi, beforeEach } from "vitest";
import { EventEmitter } from "node:events";
import { createEventBus, type EventBus } from "./event-bus.js";

// Mock modules before importing SessionManager
vi.mock("./profiles.js", () => ({
  resolveProfile: async (name: string) => ({
    env: { PROFILE: name },
    claudeArgs: [],
    clean: false,
    cwd: undefined,
    ralph: { prompt: `ralph-${name}` },
    stripAuth: false,
  }),
  assembleSessionDir: async () => "/tmp/test-sandbox",
  teardownSessionDir: async () => {},
}));

vi.mock("./console.js", () => ({
  console: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

// Mock ClaudeIO as EventEmitter with stub methods
vi.mock("./pty.js", async () => {
  const { EventEmitter } = await import("node:events");
  const { vi: _vi } = await import("vitest");
  class MockPTY extends EventEmitter {
    pid = Math.floor(Math.random() * 90000) + 10000;
    spawn = _vi.fn();
    write = _vi.fn();
    resize = _vi.fn();
    kill = _vi.fn();
  }
  return { ClaudeIO: MockPTY };
});

import { SessionManager } from "./session.js";

function createManager(bus?: EventBus) {
  return new SessionManager({
    bus: bus ?? createEventBus(),
    cwd: "/tmp/test",
    defaultProfile: "default",
    sharedPluginArgs: [],
  });
}

describe("SessionManager", () => {
  let bus: EventBus;
  let mgr: SessionManager;

  beforeEach(() => {
    bus = createEventBus();
    mgr = createManager(bus);
  });

  it("starts empty with no active session", () => {
    expect(mgr.activeId).toBe("");
    expect(mgr.active).toBeUndefined();
    expect(mgr.sessions.size).toBe(0);
  });

  it("create() adds session and auto-activates first", async () => {
    const session = await mgr.create("main");
    expect(mgr.sessions.size).toBe(1);
    expect(mgr.activeId).toBe("main");
    expect(session.id).toBe("main");
    expect(session.pty.spawn).toHaveBeenCalled();
  });

  it("create() second session does not auto-activate", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    expect(mgr.activeId).toBe("main");
  });

  it("create() with activate: true activates second session", async () => {
    await mgr.create("main");
    await mgr.create("debug", { activate: true });
    expect(mgr.activeId).toBe("debug");
  });

  it("create() duplicate ID throws", async () => {
    await mgr.create("main");
    await expect(mgr.create("main")).rejects.toThrow('already exists');
  });

  it("switch() changes active session", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    mgr.switch("debug");
    expect(mgr.activeId).toBe("debug");
  });

  it("switch() nonexistent ID throws", async () => {
    await mgr.create("main");
    expect(() => mgr.switch("nope")).toThrow("not found");
  });

  it("switch() exited session throws", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    // Simulate exit
    const debugSession = mgr.sessions.get("debug")!;
    debugSession.exitCode = 0;
    expect(() => mgr.switch("debug")).toThrow("has exited");
  });

  it("switch() emits session-switch event", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    const fn = vi.fn();
    mgr.on("session-switch", fn);
    mgr.switch("debug");
    expect(fn).toHaveBeenCalledWith({ from: "main", to: "debug" });
  });

  it("switch() saves and restores bus state", async () => {
    await mgr.create("main");
    bus.set("session.file", "main.ts");
    bus.set("status.ralph", "busy");

    await mgr.create("debug");
    mgr.switch("debug");

    // Old state should be cleared
    expect(bus.get("session.file")).toBeUndefined();
    expect(bus.get("status.ralph")).toBeUndefined();

    // Set state for debug session
    bus.set("session.file", "debug.ts");

    // Switch back
    mgr.switch("main");
    expect(bus.get("session.file")).toBe("main.ts");
    expect(bus.get("status.ralph")).toBe("busy");
  });

  it("switch() updates pty.pid on bus", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    const debugPid = mgr.sessions.get("debug")!.pty.pid;
    mgr.switch("debug");
    expect(bus.get("pty.pid")).toBe(debugPid);
  });

  it("active session PTY data emits on manager", async () => {
    await mgr.create("main");
    const fn = vi.fn();
    mgr.on("data", fn);
    // Simulate PTY data
    mgr.sessions.get("main")!.pty.emit("data", "hello");
    expect(fn).toHaveBeenCalledWith("hello");
  });

  it("background session PTY data does NOT emit on manager", async () => {
    await mgr.create("main");
    await mgr.create("bg");
    const fn = vi.fn();
    mgr.on("data", fn);
    // bg is not active, its data shouldn't emit
    mgr.sessions.get("bg")!.pty.emit("data", "hidden");
    expect(fn).not.toHaveBeenCalled();
  });

  it("scrollback is capped at 500 lines", async () => {
    await mgr.create("main");
    const session = mgr.sessions.get("main")!;
    // Emit enough data to exceed 500 lines
    const bigData = Array.from({ length: 600 }, (_, i) => `line${i}`).join("\n");
    session.pty.emit("data", bigData);
    expect(session.scrollback.length).toBeLessThanOrEqual(500);
  });

  it("kill() sends SIGTERM", async () => {
    await mgr.create("main");
    mgr.kill("main");
    expect(mgr.sessions.get("main")!.pty.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("kill() on nonexistent session is safe", () => {
    expect(() => mgr.kill("nope")).not.toThrow();
  });

  it("active session exit auto-switches to next live", async () => {
    await mgr.create("main");
    await mgr.create("backup");
    const switchFn = vi.fn();
    mgr.on("session-switch", switchFn);
    // Simulate main exiting (async handler needs a tick to complete)
    mgr.sessions.get("main")!.pty.emit("exit", 0);
    await new Promise(r => setTimeout(r, 10));
    expect(mgr.activeId).toBe("backup");
  });

  it("all sessions exit emits all-exited", async () => {
    await mgr.create("main");
    const fn = vi.fn();
    mgr.on("all-exited", fn);
    mgr.sessions.get("main")!.pty.emit("exit", 0);
    await new Promise(r => setTimeout(r, 10));
    expect(fn).toHaveBeenCalledWith(0);
  });

  it("list() returns correct status", async () => {
    await mgr.create("main");
    await mgr.create("debug");
    mgr.sessions.get("debug")!.exitCode = 1;
    const list = mgr.list();
    expect(list).toEqual([
      { id: "main", profile: "default", cwd: "/tmp/test", active: true, exited: false, exitCode: undefined },
      { id: "debug", profile: "default", cwd: "/tmp/test", active: false, exited: true, exitCode: 1 },
    ]);
  });

  it("rename() works and updates activeId", async () => {
    await mgr.create("main");
    mgr.rename("main", "primary");
    expect(mgr.sessions.has("primary")).toBe(true);
    expect(mgr.sessions.has("main")).toBe(false);
    expect(mgr.activeId).toBe("primary");
  });

  it("rename() to existing name throws", async () => {
    await mgr.create("main");
    await mgr.create("other");
    expect(() => mgr.rename("main", "other")).toThrow("already exists");
  });

  it("write() forwards to active PTY", async () => {
    await mgr.create("main");
    mgr.write("hello");
    expect(mgr.sessions.get("main")!.pty.write).toHaveBeenCalledWith("hello");
  });

  it("resize() forwards to active PTY", async () => {
    await mgr.create("main");
    mgr.resize(120, 40);
    expect(mgr.sessions.get("main")!.pty.resize).toHaveBeenCalledWith(120, 40);
  });

  it("profile.ralph is set on bus for active session", async () => {
    await mgr.create("main");
    expect(bus.get("profile.ralph")).toEqual({ prompt: "ralph-default" });
  });

  it("create() with cwd uses custom directory", async () => {
    const session = await mgr.create("custom", { cwd: "/home/test/project" });
    expect(session.cwd).toBe("/home/test/project");
    const list = mgr.list();
    expect(list[0].cwd).toBe("/home/test/project");
  });

  it("create() without cwd falls back to manager cwd", async () => {
    const session = await mgr.create("default-cwd");
    expect(session.cwd).toBe("/tmp/test");
  });

  it("create() emits session-created event", async () => {
    const fn = vi.fn();
    mgr.on("session-created", fn);
    await mgr.create("main");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn.mock.calls[0][0].id).toBe("main");
  });
});
