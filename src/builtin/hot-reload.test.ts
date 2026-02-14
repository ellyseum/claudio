import { describe, it, expect } from "vitest";
import { categorizeChange } from "./hot-reload.js";

describe("hot-reload", () => {
  describe("categorizeChange", () => {
    // Layer A: web/ prefix
    it("categorizes web/ files as 'web'", () => {
      expect(categorizeChange("web/index.html")).toBe("web");
      expect(categorizeChange("web/style.css")).toBe("web");
      expect(categorizeChange("web/app.js")).toBe("web");
    });

    // Layer C: core files at root (cli.js is the shell — NOT a core file)
    it("categorizes core files as 'self'", () => {
      expect(categorizeChange("core.js")).toBe("self");
      expect(categorizeChange("session.js")).toBe("self");
      expect(categorizeChange("pty.js")).toBe("self");
      expect(categorizeChange("bridge.js")).toBe("self");
      expect(categorizeChange("event-bus.js")).toBe("self");
      expect(categorizeChange("plugin-loader.js")).toBe("self");
      expect(categorizeChange("snapshot.js")).toBe("self");
      expect(categorizeChange("console.js")).toBe("self");
      expect(categorizeChange("config.js")).toBe("self");
      expect(categorizeChange("profiles.js")).toBe("self");
      expect(categorizeChange("identity.js")).toBe("self");
      expect(categorizeChange("plugins.js")).toBe("self");
      expect(categorizeChange("plugin-gen.js")).toBe("self");
      expect(categorizeChange("client.js")).toBe("self");
    });

    // Layer B: everything else
    it("categorizes builtins as 'session'", () => {
      expect(categorizeChange("builtin/ralph.js")).toBe("session");
      expect(categorizeChange("builtin/web-server.js")).toBe("session");
      expect(categorizeChange("builtin/terminal.js")).toBe("session");
      expect(categorizeChange("builtin/hot-reload.js")).toBe("session");
      expect(categorizeChange("builtin/session-parser.js")).toBe("session");
    });

    it("categorizes other subdirectory files as 'session'", () => {
      expect(categorizeChange("mcp/remote-server.js")).toBe("session");
      expect(categorizeChange("recipes/engine.js")).toBe("session");
      expect(categorizeChange("clio/parser.js")).toBe("session");
    });

    it("categorizes non-core root files as 'session'", () => {
      expect(categorizeChange("ansi.js")).toBe("session");
      expect(categorizeChange("ralph.js")).toBe("session");
      expect(categorizeChange("hooks.js")).toBe("session");
      expect(categorizeChange("tmux.js")).toBe("session");
      expect(categorizeChange("audit.js")).toBe("session");
      expect(categorizeChange("cli.js")).toBe("session"); // shell — never triggers self-reload
    });

    // Ignored files
    it("ignores .d.ts files", () => {
      expect(categorizeChange("cli.d.ts")).toBeNull();
      expect(categorizeChange("builtin/ralph.d.ts")).toBeNull();
    });

    it("ignores .js.map files", () => {
      expect(categorizeChange("cli.js.map")).toBeNull();
      expect(categorizeChange("builtin/ralph.js.map")).toBeNull();
    });

    it("ignores non-code files", () => {
      expect(categorizeChange("README.md")).toBeNull();
      expect(categorizeChange("tsconfig.json")).toBeNull();
    });

    // Windows path normalization
    it("normalizes backslashes", () => {
      expect(categorizeChange("web\\index.html")).toBe("web");
      expect(categorizeChange("builtin\\ralph.js")).toBe("session");
    });

    // Core files in subdirectories are NOT self (only root)
    it("does not categorize nested core-named files as 'self'", () => {
      expect(categorizeChange("builtin/session.js")).toBe("session");
      expect(categorizeChange("mcp/cli.js")).toBe("session");
    });
  });
});
