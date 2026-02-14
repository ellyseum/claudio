import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { join } from "node:path";
import { mkdirSync, existsSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const TEST_DIR = join(tmpdir(), `claudio-snapshot-test-${process.pid}`);

// Mock homedir so we don't touch real ~/.claudio
vi.mock("node:os", async (importOriginal) => {
  const os = await importOriginal() as typeof import("node:os");
  const { join: pjoin } = await import("node:path");
  const { tmpdir: td } = os;
  return {
    ...os,
    homedir: () => pjoin(td(), `claudio-snapshot-test-${process.pid}`),
  };
});

vi.mock("./console.js", () => ({
  console: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

import { saveSnapshot, loadSnapshot, deleteSnapshot, SNAPSHOT_PATH } from "./snapshot.js";
import { createEventBus } from "./event-bus.js";

describe("Snapshot", () => {
  beforeEach(() => {
    mkdirSync(join(TEST_DIR, ".claudio"), { recursive: true });
  });

  afterEach(() => {
    try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
  });

  describe("saveSnapshot + loadSnapshot round-trip", () => {
    it("saves and loads a valid snapshot", () => {
      const bus = createEventBus();
      bus.set("web.url", "https://localhost:3100");
      bus.set("web.token", "test-token-123");
      bus.set("web.port", 3100);
      bus.set("web.certPath", "/certs/cert.pem");
      bus.set("web.keyPath", "/certs/key.pem");
      bus.set("session.resumeId", "resume-abc");

      const mockManager = {
        activeId: "main",
        sessions: new Map([
          ["main", {
            id: "main",
            profile: "user",
            cwd: "/home/test",
            scrollback: ["line1", "line2", "line3"],
            args: ["--resume", "old-id"],
            exitCode: undefined,
            state: new Map(),
          }],
          ["bg", {
            id: "bg",
            profile: "dev",
            cwd: "/tmp",
            scrollback: ["bg-line1"],
            args: [],
            exitCode: undefined,
            state: new Map([["session.resumeId", "resume-bg"]]),
          }],
        ]),
        list: () => [
          { id: "main", profile: "user", cwd: "/home/test", active: true, exited: false },
          { id: "bg", profile: "dev", cwd: "/tmp", active: false, exited: false },
        ],
      } as any;

      saveSnapshot(mockManager, bus, { profile: "user", identity: "dev", debug: true });

      const snapshot = loadSnapshot();
      expect(snapshot).not.toBeNull();
      expect(snapshot!.version).toBe(1);
      expect(snapshot!.web.port).toBe(3100);
      expect(snapshot!.web.token).toBe("test-token-123");
      expect(snapshot!.web.certPath).toBe("/certs/cert.pem");
      expect(snapshot!.web.keyPath).toBe("/certs/key.pem");
      expect(snapshot!.sessions).toHaveLength(2);
      expect(snapshot!.sessions[0].id).toBe("main");
      expect(snapshot!.sessions[0].resumeId).toBe("resume-abc");
      expect(snapshot!.sessions[0].isActive).toBe(true);
      expect(snapshot!.sessions[1].id).toBe("bg");
      expect(snapshot!.sessions[1].resumeId).toBe("resume-bg");
      expect(snapshot!.sessions[1].isActive).toBe(false);
      expect(snapshot!.profile).toBe("user");
      expect(snapshot!.identity).toBe("dev");
      expect(snapshot!.debug).toBe(true);
    });

    it("skips exited sessions", () => {
      const bus = createEventBus();
      bus.set("web.port", 3100);
      bus.set("web.token", "tok");

      const mockManager = {
        activeId: "main",
        sessions: new Map([
          ["main", {
            id: "main", profile: "user", cwd: "/tmp",
            scrollback: [], args: [], exitCode: undefined, state: new Map(),
          }],
          ["dead", {
            id: "dead", profile: "user", cwd: "/tmp",
            scrollback: [], args: [], exitCode: 0, state: new Map(),
          }],
        ]),
        list: () => [
          { id: "main", active: true, exited: false },
          { id: "dead", active: false, exited: true },
        ],
      } as any;

      saveSnapshot(mockManager, bus, { profile: "user", debug: false });
      const snapshot = loadSnapshot();
      expect(snapshot!.sessions).toHaveLength(1);
      expect(snapshot!.sessions[0].id).toBe("main");
    });
  });

  describe("loadSnapshot", () => {
    it("returns null when file does not exist", () => {
      expect(loadSnapshot()).toBeNull();
    });

    it("returns null for corrupt JSON", () => {
      writeFileSync(SNAPSHOT_PATH, "not json at all");
      expect(loadSnapshot()).toBeNull();
    });

    it("returns null for wrong version", () => {
      writeFileSync(SNAPSHOT_PATH, JSON.stringify({ version: 99 }));
      expect(loadSnapshot()).toBeNull();
    });

    it("returns null for missing sessions array", () => {
      writeFileSync(SNAPSHOT_PATH, JSON.stringify({ version: 1, timestamp: "" }));
      expect(loadSnapshot()).toBeNull();
    });
  });

  describe("deleteSnapshot", () => {
    it("removes the file", () => {
      writeFileSync(SNAPSHOT_PATH, "{}");
      expect(existsSync(SNAPSHOT_PATH)).toBe(true);
      deleteSnapshot();
      expect(existsSync(SNAPSHOT_PATH)).toBe(false);
    });

    it("does not throw if file already gone", () => {
      expect(() => deleteSnapshot()).not.toThrow();
    });
  });
});
