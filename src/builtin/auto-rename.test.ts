import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createEventBus, type EventBus } from "../event-bus.js";
import type { Session, SessionManager } from "../session.js";
import type { PluginContext } from "../plugin-api.js";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Mock fs so session map persistence doesn't touch real disk
vi.mock("node:fs", async () => {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => "{}"),
    writeFileSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

const mockExistsSync = existsSync as ReturnType<typeof vi.fn>;
const mockReadFileSync = readFileSync as ReturnType<typeof vi.fn>;
const mockWriteFileSync = writeFileSync as ReturnType<typeof vi.fn>;

// Helper: create a mock session with controllable PTY
function mockSession(id: string, args: string[] = [], sessionProfile = "test"): Session {
  return {
    id,
    profile: sessionProfile,
    cwd: "/tmp",
    pty: {
      write: vi.fn(),
      on: vi.fn(),
      pid: 1234,
      kill: vi.fn(),
      spawn: vi.fn(),
    } as any,
    args,
    env: {},
    state: new Map(),
    scrollback: [],
  };
}

// Helper: create a mock SessionManager
function mockManager(sessions: Session[]): SessionManager & EventEmitter {
  const mgr = new EventEmitter() as SessionManager & EventEmitter;
  (mgr as any).sessions = new Map(sessions.map(s => [s.id, s]));
  (mgr as any).activeId = sessions[0]?.id ?? "";
  (mgr as any).active = sessions[0];
  return mgr;
}

describe("auto-rename plugin", () => {
  let bus: EventBus;
  let pluginCtx: PluginContext;

  beforeEach(() => {
    vi.clearAllMocks();
    mockExistsSync.mockReturnValue(false);
    mockReadFileSync.mockReturnValue("{}");
    bus = createEventBus();
    pluginCtx = {
      bus,
      profile: "dev",
      write: vi.fn(),
      flags: {},
    } as any;
  });

  it("sends /rename on fresh session after mode line detected", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    // Simulate session creation
    manager.emit("session-created", session);

    // Simulate session-parser detecting mode line
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");

    // Wait for the 500ms delay
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).toHaveBeenCalledWith("/rename claudio-dev\n");
    expect(bus.get("sessions.main.conversationName")).toBe("claudio-dev");

    await plugin.destroy!();
  });

  it("skips rename on resume sessions", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--resume", "abc123"]);
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    // Even after mode line, no rename should happen
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("skips rename on --continue sessions", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--continue"]);
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("respects --claudio-no-rename flag", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: { "--claudio-no-rename": true } });

    manager.emit("session-created", session);
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("uses custom prefix from --claudio-rename-prefix", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: { "--claudio-rename-prefix": "honeybee" } });

    manager.emit("session-created", session);
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).toHaveBeenCalledWith("/rename honeybee-dev\n");

    await plugin.destroy!();
  });

  it("does not double-rename the same session", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    // Emit again — should not trigger a second rename
    bus.set("sessions.main.state", { mode: "bypass" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).toHaveBeenCalledTimes(1);

    await plugin.destroy!();
  });

  it("cleans up on session exit", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    // Exit before mode line arrives — should clean up pending rename
    manager.emit("session-exit", { id: "main" });

    // Now mode line arrives — should NOT rename (session already exited)
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("persists session map to disk on rename", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    // Should have written session map
    expect(mockWriteFileSync).toHaveBeenCalled();
    const [filePath, content] = mockWriteFileSync.mock.calls[0];
    expect(filePath).toContain("session-map.json");

    const map = JSON.parse(content as string);
    expect(map["claudio-dev"]).toBeDefined();
    expect(map["claudio-dev"].profile).toBe("test");
    expect(map["claudio-dev"].resumeId).toBeNull();
    expect(map["claudio-dev"].updatedAt).toBeDefined();

    await plugin.destroy!();
  });

  it("re-establishes session→name mapping on resume", async () => {
    // Simulate existing session map with a known entry
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      "claudio-dev": { profile: "test", resumeId: "abc123", updatedAt: "2026-02-14T00:00:00Z" },
    }));

    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--resume", "abc123"], "test");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    // Emit session-created for a resume session
    manager.emit("session-created", session);

    // Should NOT rename (it's a resume)
    bus.set("sessions.main.state", { mode: "default" });
    bus.emit("session");
    await new Promise(r => setTimeout(r, 600));

    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });
});

describe("auto-rename exports", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("getResumeId returns null when map is empty", async () => {
    mockExistsSync.mockReturnValue(false);
    const { getResumeId } = await import("./auto-rename.js");
    expect(getResumeId("nonexistent")).toBeNull();
  });

  it("getResumeId returns the resume ID from session map", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      "claudio-dev": { profile: "dev", resumeId: "sess-abc", updatedAt: "2026-02-14T00:00:00Z" },
    }));
    const { getResumeId } = await import("./auto-rename.js");
    expect(getResumeId("claudio-dev")).toBe("sess-abc");
  });

  it("getMostRecent returns the newest entry", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      "claudio-old": { profile: "old", resumeId: "a", updatedAt: "2026-02-13T00:00:00Z" },
      "claudio-new": { profile: "new", resumeId: "b", updatedAt: "2026-02-14T00:00:00Z" },
    }));
    const { getMostRecent } = await import("./auto-rename.js");
    const result = getMostRecent();
    expect(result?.name).toBe("claudio-new");
    expect(result?.entry.resumeId).toBe("b");
  });

  it("getByProfile returns entry matching profile", async () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      "claudio-dev": { profile: "dev", resumeId: "x", updatedAt: "2026-02-14T00:00:00Z" },
      "claudio-prod": { profile: "prod", resumeId: "y", updatedAt: "2026-02-14T00:00:00Z" },
    }));
    const { getByProfile } = await import("./auto-rename.js");
    const result = getByProfile("prod");
    expect(result?.name).toBe("claudio-prod");
    expect(result?.entry.resumeId).toBe("y");
  });

  it("getMostRecent returns null when map is empty", async () => {
    mockExistsSync.mockReturnValue(false);
    const { getMostRecent } = await import("./auto-rename.js");
    expect(getMostRecent()).toBeNull();
  });
});
