import { describe, it, expect, vi } from "vitest";
import { createEventBus } from "../event-bus.js";
import type { PluginContext } from "../plugin-api.js";

// Mock ws to avoid real WebSocket server
vi.mock("ws", () => ({
  WebSocketServer: class { close() {} },
}));

// Mock console to avoid tmux overlay in tests
vi.mock("../console.js", () => ({
  console: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

import plugin from "./web-server.js";

function makeCtx(flags: Record<string, unknown> = {}): PluginContext {
  return {
    write: () => {},
    profile: "test",
    pid: 1234,
    cwd: "/tmp",
    bus: createEventBus(),
    flags,
    args: [],
  };
}

describe("web-server plugin", () => {
  it("has correct metadata", () => {
    expect(plugin.name).toBe("web-server");
    expect(plugin.order?.priority).toBe(-30);
    expect(plugin.flags?.length).toBeGreaterThan(0);
  });

  it("skips init when --no-web is true", async () => {
    const ctx = makeCtx({ "--no-web": true });
    // Should not throw — no server started
    await plugin.init?.(ctx);
    await plugin.destroy?.();
  });

  it("registers all expected flags", () => {
    const names = plugin.flags?.map(f => f.name) ?? [];
    expect(names).toContain("--no-web");
    expect(names).toContain("--web-port");
    expect(names).toContain("--web-token");
    expect(names).toContain("--web-tls-cert");
    expect(names).toContain("--web-tls-key");
  });

  it("--web-port has no default (auto-probed)", () => {
    const portFlag = plugin.flags?.find(f => f.name === "--web-port");
    expect(portFlag?.default).toBeUndefined();
  });

  it("--no-web defaults to false", () => {
    const noWebFlag = plugin.flags?.find(f => f.name === "--no-web");
    expect(noWebFlag?.default).toBe(false);
  });

  it("registers bridge handlers for hook forwarding", () => {
    expect(plugin.bridgeHandlers).toBeDefined();
    expect(plugin.bridgeHandlers!.PreToolUse).toBeTypeOf("function");
    expect(plugin.bridgeHandlers!.PostToolUse).toBeTypeOf("function");
    expect(plugin.bridgeHandlers!.Notification).toBeTypeOf("function");
  });

  it("bridge handlers return exitCode 0 (allow)", async () => {
    const req = { event: "PreToolUse", tool: "Edit" };
    const result = await plugin.bridgeHandlers!.PreToolUse(req);
    expect(result.exitCode).toBe(0);
  });
});
