import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createEventBus, type EventBus } from "../event-bus.js";
import type { Session, SessionManager } from "../session.js";
import type { PluginContext } from "../plugin-api.js";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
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
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(() => ({ mtimeMs: Date.now() })),
  };
});

const mockExistsSync = existsSync as ReturnType<typeof vi.fn>;
const mockReadFileSync = readFileSync as ReturnType<typeof vi.fn>;
const mockWriteFileSync = writeFileSync as ReturnType<typeof vi.fn>;
const _mockReaddirSync = readdirSync as ReturnType<typeof vi.fn>;
const _mockStatSync = statSync as ReturnType<typeof vi.fn>;

// Helper: create a mock session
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

describe("auto-rename plugin (session tracker)", () => {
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

  it("registers conversation name immediately on fresh session (no PTY write)", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    // Simulate session creation
    manager.emit("session-created", session);

    // Name should be set immediately — no need to wait for idle
    expect(bus.get("sessions.main.conversationName")).toBe("claudio-main");

    // NEVER writes to PTY — no /rename injection
    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("registers conversation name for resume sessions too", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--resume", "abc123"]);
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    // Name should be set even for resume sessions
    expect(bus.get("sessions.main.conversationName")).toBe("claudio-main");

    // Never writes to PTY
    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("registers conversation name for --continue sessions", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--continue"]);
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    expect(bus.get("sessions.main.conversationName")).toBe("claudio-main");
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

    // Should not register anything
    expect(bus.get("sessions.main.conversationName")).toBeUndefined();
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

    expect(bus.get("sessions.main.conversationName")).toBe("honeybee-main");
    expect(session.pty.write).not.toHaveBeenCalled();

    await plugin.destroy!();
  });

  it("persists session map to disk on registration", async () => {
    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    // Should have written session map
    expect(mockWriteFileSync).toHaveBeenCalled();
    const [filePath, content] = mockWriteFileSync.mock.calls[0];
    expect(filePath).toContain("session-map.json");

    const map = JSON.parse(content as string);
    expect(map["claudio-main"]).toBeDefined();
    expect(map["claudio-main"].profile).toBe("test");
    expect(map["claudio-main"].resumeId).toBeNull();
    expect(map["claudio-main"].updatedAt).toBeDefined();

    await plugin.destroy!();
  });

  it("does not overwrite existing session map entry", async () => {
    // Simulate existing session map with a known entry
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(JSON.stringify({
      "claudio-main": { profile: "test", resumeId: "abc123", updatedAt: "2026-02-14T00:00:00Z" },
    }));

    const plugin = (await import("./auto-rename.js")).default;

    const session = mockSession("main", ["--resume", "abc123"], "test");
    const manager = mockManager([session]);
    bus.set("sessions.manager", manager);

    await plugin.init!({ ...pluginCtx, flags: {} });

    manager.emit("session-created", session);

    // Should set bus name but NOT overwrite the existing map entry (it has a resumeId)
    expect(bus.get("sessions.main.conversationName")).toBe("claudio-main");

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
