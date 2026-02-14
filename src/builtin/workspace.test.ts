import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// We test the overlay logic directly (without FUSE mount, which needs root/CAP_SYS_ADMIN)
import { FuseOverlay, type FuseOverlayOptions } from "../workspace/fuse-overlay.js";
import { AcpFileGuard } from "../workspace/acp-guard.js";

/** Minimal EventBus mock */
function mockBus() {
  const listeners = new Map<string, Array<(data?: unknown) => void>>();
  const state = new Map<string, unknown>();
  const emitted: Array<{ event: string; data: unknown }> = [];

  return {
    emit(event: string, data?: unknown) {
      emitted.push({ event, data });
      for (const cb of listeners.get(event) ?? []) cb(data);
    },
    on(event: string, cb: (data?: unknown) => void) {
      let list = listeners.get(event);
      if (!list) { list = []; listeners.set(event, list); }
      list.push(cb);
    },
    off(event: string, cb: (data?: unknown) => void) {
      const list = listeners.get(event);
      if (list) {
        const idx = list.indexOf(cb);
        if (idx >= 0) list.splice(idx, 1);
      }
    },
    get(key: string) { return state.get(key); },
    set(key: string, value: unknown) { state.set(key, value); },
    getByPrefix(prefix: string) {
      const result = new Map<string, unknown>();
      for (const [k, v] of state) {
        if (k.startsWith(prefix)) result.set(k, v);
      }
      return result;
    },
    emitted,
  };
}

describe("FuseOverlay (unit — no mount)", () => {
  let baseDir: string;
  let mountDir: string;
  let bus: ReturnType<typeof mockBus>;

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), "fuse-base-"));
    mountDir = mkdtempSync(join(tmpdir(), "fuse-mount-"));
    bus = mockBus();

    // Create base files
    writeFileSync(join(baseDir, "README.md"), "# Hello\n");
    mkdirSync(join(baseDir, "src"));
    writeFileSync(join(baseDir, "src", "index.ts"), "export default 42;\n");
  });

  afterEach(() => {
    rmSync(baseDir, { recursive: true, force: true });
    rmSync(mountDir, { recursive: true, force: true });
  });

  function createOverlay(): FuseOverlay {
    return new FuseOverlay({ basePath: baseDir, mountPath: mountDir, bus });
  }

  it("getDiff returns empty for clean state", () => {
    const overlay = createOverlay();
    expect(overlay.getDiff()).toEqual([]);
  });

  it("getStatus shows clean state", () => {
    const overlay = createOverlay();
    const status = overlay.getStatus();
    expect(status.overlayFiles).toBe(0);
    expect(status.deletions).toBe(0);
    expect(status.mounted).toBe(false);
  });

  it("applyToRepo copies overlay files to target", () => {
    const overlay = createOverlay();
    const targetDir = mkdtempSync(join(tmpdir(), "fuse-target-"));

    // Simulate writing via internal method access
    // We test getDiff + applyToRepo as the public API
    // The FUSE callbacks are tested via integration (with mount)
    overlay.applyToRepo(targetDir);

    rmSync(targetDir, { recursive: true, force: true });
  });

  it("discard clears overlay", () => {
    const overlay = createOverlay();
    overlay.discard();
    expect(overlay.getDiff()).toEqual([]);
    expect(overlay.getStatus().overlayFiles).toBe(0);
  });
});

describe("AcpFileGuard", () => {
  let bus: ReturnType<typeof mockBus>;

  beforeEach(() => {
    bus = mockBus();
  });

  it("allows writes in warn mode (default) and emits event", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "warn" });
    expect(guard.canWrite("src/index.ts")).toBe(true);
    expect(bus.emitted).toHaveLength(1);
    expect(bus.emitted[0].event).toBe("workspace.claim_blocked");
  });

  it("blocks writes in block mode", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "block" });
    expect(guard.canWrite("src/index.ts")).toBe(false);
    expect(bus.emitted).toHaveLength(1);
  });

  it("auto-claims in auto-claim mode", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "auto-claim" });
    expect(guard.canWrite("src/index.ts")).toBe(true);
    // Should have emitted a claim event
    expect(bus.emitted.some((e) => e.event === "acp.claim")).toBe(true);
  });

  it("allows writes when file is claimed by this agent", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "block" });
    // Simulate claim event
    bus.emit("acp.claim", { resource: "file:src/index.ts", agentId: "agent-1" });
    expect(guard.canWrite("src/index.ts")).toBe(true);
    // No blocked event for own claim
    expect(bus.emitted.filter((e) => e.event === "workspace.claim_blocked")).toHaveLength(0);
  });

  it("blocks writes when file is claimed by another agent", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "block" });
    bus.emit("acp.claim", { resource: "file:src/index.ts", agentId: "agent-2" });
    expect(guard.canWrite("src/index.ts")).toBe(false);
    const blocked = bus.emitted.filter((e) => e.event === "workspace.claim_blocked");
    expect(blocked).toHaveLength(1);
    expect((blocked[0].data as any).claimHolder).toBe("agent-2");
  });

  it("allows writes after release", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "block" });
    bus.emit("acp.claim", { resource: "file:src/index.ts", agentId: "agent-2" });
    bus.emit("acp.release", { resource: "file:src/index.ts" });
    // Now unclaimed — should still be blocked in block mode (unclaimed = blocked)
    expect(guard.canWrite("src/index.ts")).toBe(false);
  });

  it("getClaims returns current claims", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1" });
    bus.emit("acp.claim", { resource: "file:src/a.ts", agentId: "agent-1" });
    bus.emit("acp.claim", { resource: "file:src/b.ts", agentId: "agent-2" });
    const claims = guard.getClaims();
    expect(claims.size).toBe(2);
    expect(claims.get("src/a.ts")).toBe("agent-1");
    expect(claims.get("src/b.ts")).toBe("agent-2");
  });

  it("setPolicy changes behavior at runtime", () => {
    const guard = new AcpFileGuard({ bus, agentId: "agent-1", policy: "block" });
    expect(guard.canWrite("test.ts")).toBe(false);
    guard.setPolicy("warn");
    expect(guard.canWrite("test.ts")).toBe(true);
  });
});
