import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NgrokTunnel } from "./tunnel.js";
import { EventEmitter } from "node:events";

// Mock child_process
vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

import { spawn } from "node:child_process";

function createMockProcess(): EventEmitter & { kill: ReturnType<typeof vi.fn> } {
  const proc = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  proc.kill = vi.fn();
  return proc;
}

describe("NgrokTunnel", () => {
  let defaultMockProc: ReturnType<typeof createMockProcess>;

  beforeEach(() => {
    defaultMockProc = createMockProcess();
    vi.stubGlobal("fetch", vi.fn());
    vi.mocked(spawn).mockReturnValue(defaultMockProc as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("url is null before start", () => {
    const tunnel = new NgrokTunnel(3100);
    expect(tunnel.url).toBeNull();
  });

  it("detects existing ngrok tunnel", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        tunnels: [{ public_url: "https://existing.ngrok.io", proto: "https" }],
      }),
    } as Response);

    const tunnel = new NgrokTunnel(3100);
    const url = await tunnel.start();

    expect(url).toBe("https://existing.ngrok.io");
    expect(tunnel.url).toBe("https://existing.ngrok.io");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("spawns ngrok process if no existing tunnel", async () => {
    let callCount = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      callCount++;
      if (callCount <= 3) throw new Error("not ready");
      return {
        ok: true,
        json: () => Promise.resolve({
          tunnels: [{ public_url: "https://new.ngrok.io", proto: "https" }],
        }),
      } as Response;
    });

    const tunnel = new NgrokTunnel(3100);
    const url = await tunnel.start();

    expect(spawn).toHaveBeenCalledWith("ngrok", ["http", "3100"], {
      stdio: "ignore",
      detached: false,
    });
    expect(url).toBe("https://new.ngrok.io");
  });

  it("prefers HTTPS tunnel over HTTP", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        tunnels: [
          { public_url: "http://http.ngrok.io", proto: "http" },
          { public_url: "https://https.ngrok.io", proto: "https" },
        ],
      }),
    } as Response);

    const tunnel = new NgrokTunnel(3100);
    const url = await tunnel.start();

    expect(url).toBe("https://https.ngrok.io");
  });

  it("falls back to first tunnel if no HTTPS", async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({
        tunnels: [{ public_url: "http://fallback.ngrok.io", proto: "http" }],
      }),
    } as Response);

    const tunnel = new NgrokTunnel(3100);
    const url = await tunnel.start();

    expect(url).toBe("http://fallback.ngrok.io");
  });

  it("throws if tunnel URL never appears", async () => {
    // All fetch calls fail — pollForUrl exhausts attempts
    vi.mocked(fetch).mockRejectedValue(new Error("not ready"));

    const tunnel = new NgrokTunnel(3100);
    await expect(tunnel.start()).rejects.toThrow("ngrok failed to start");
  }, 60_000); // Generous timeout — polls take real time via sleep()

  it("stop kills the process and clears URL", async () => {
    // Make start() succeed: existing check fails 3 times, then post-spawn poll succeeds
    const mockProc = createMockProcess();
    vi.mocked(spawn).mockReturnValue(mockProc as unknown as ReturnType<typeof spawn>);

    let callCount = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      callCount++;
      if (callCount <= 3) throw new Error("not ready");
      return {
        ok: true,
        json: () => Promise.resolve({
          tunnels: [{ public_url: "https://test.ngrok.io", proto: "https" }],
        }),
      } as Response;
    });

    const tunnel = new NgrokTunnel(3100);
    await tunnel.start();
    expect(tunnel.url).toBe("https://test.ngrok.io");

    tunnel.stop();
    expect(tunnel.url).toBeNull();
    expect(mockProc.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("handles ngrok process exit gracefully", async () => {
    const mockProc = createMockProcess();
    vi.mocked(spawn).mockReturnValue(mockProc as unknown as ReturnType<typeof spawn>);

    let callCount = 0;
    vi.mocked(fetch).mockImplementation(async () => {
      callCount++;
      if (callCount <= 3) throw new Error("not ready");
      return {
        ok: true,
        json: () => Promise.resolve({
          tunnels: [{ public_url: "https://test.ngrok.io", proto: "https" }],
        }),
      } as Response;
    });

    const tunnel = new NgrokTunnel(3100);
    await tunnel.start();

    expect(tunnel.url).toBe("https://test.ngrok.io");

    // Simulate process exit
    mockProc.emit("exit", 1);
    expect(tunnel.url).toBeNull();
  });
});
