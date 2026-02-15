import { describe, it, expect, vi } from "vitest";
import plugin from "./voice-call.js";

describe("voice-call plugin", () => {
  it("has correct name and description", () => {
    expect(plugin.name).toBe("voice-call");
    expect(plugin.description).toBe("Voice calls");
  });

  it("orders after web-server", () => {
    expect(plugin.order?.after).toContain("web-server");
  });

  it("has --voice-call flag (boolean, default false)", () => {
    const flag = plugin.flags?.find((f) => f.name === "--voice-call");
    expect(flag).toBeTruthy();
    expect(flag!.type).toBe("boolean");
    expect(flag!.default).toBe(false);
  });

  it("has call subcommand", () => {
    expect(plugin.subcommands?.call).toBeTruthy();
    expect(plugin.subcommands!.call.description).toContain("voice conversation");
  });

  it("has init and destroy methods", () => {
    expect(typeof plugin.init).toBe("function");
    expect(typeof plugin.destroy).toBe("function");
  });

  it("init does nothing when --voice-call flag is false", async () => {
    // Mock a minimal plugin context
    const ctx = {
      write: vi.fn(),
      profile: "test",
      pid: 1,
      cwd: "/tmp",
      bus: {
        emit: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
        get: vi.fn(),
        set: vi.fn(),
        getByPrefix: vi.fn(),
      },
      flags: { "--voice-call": false },
      args: [],
    };

    // Should complete without error and without loading GCP deps
    await plugin.init!(ctx);

    // No bus state should be set (plugin is inactive)
    expect(ctx.bus.set).not.toHaveBeenCalled();
  });

  it("destroy completes without error when not initialized", async () => {
    await expect(plugin.destroy!()).resolves.toBeUndefined();
  });

  it("call subcommand emits voice.call.request on bus", async () => {
    const emitted: unknown[] = [];
    const ctx = {
      write: vi.fn(),
      profile: "test",
      pid: 1,
      cwd: "/tmp",
      bus: {
        emit: vi.fn().mockImplementation((event, data) => {
          if (event === "voice.call.request") emitted.push(data);
        }),
        on: vi.fn(),
        off: vi.fn(),
        get: vi.fn(),
        set: vi.fn(),
        getByPrefix: vi.fn(),
      },
      flags: {},
      args: [],
    };

    const result = await plugin.subcommands!.call.handler(["+15551234567"], ctx);

    expect(ctx.bus.emit).toHaveBeenCalledWith("voice.call.request", expect.objectContaining({
      to: "+15551234567",
      fromSession: "main",
    }));
    // Should fall through to Claude
    expect(result).toEqual(["--resume"]);
  });

  it("call subcommand logs error when no number and no default", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ctx = {
      write: vi.fn(),
      profile: "test",
      pid: 1,
      cwd: "/tmp",
      bus: { emit: vi.fn(), on: vi.fn(), off: vi.fn(), get: vi.fn(), set: vi.fn(), getByPrefix: vi.fn() },
      flags: {},
      args: [],
    };

    const result = await plugin.subcommands!.call.handler([], ctx);
    expect(result).toBeUndefined(); // void = exit
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining("No phone number"));
    consoleSpy.mockRestore();
  });
});
