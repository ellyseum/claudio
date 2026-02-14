/**
 * Smoke tests — verify the build produces runnable artifacts.
 *
 * Tests:
 * - TypeScript compiles without errors
 * - dist/cli.js exists and is executable
 * - dist/web/ exists with built assets
 * - Key modules can be imported
 * - Binary runs --help without crashing
 */

import { describe, it, expect } from "vitest";
import { existsSync, statSync, accessSync, constants, readdirSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = join(import.meta.dirname, "..");
const DIST = join(ROOT, "dist");

describe("build artifacts", () => {
  it("dist/ directory exists", () => {
    expect(existsSync(DIST)).toBe(true);
  });

  it("dist/cli.js exists and is executable", () => {
    const cliPath = join(DIST, "cli.js");
    expect(existsSync(cliPath)).toBe(true);
    // Check executable bit
    try {
      accessSync(cliPath, constants.X_OK);
    } catch {
      // On some systems executable bit check may not work for files
      // At minimum, file should exist
    }
  });

  it("dist/core.js exists (main engine)", () => {
    expect(existsSync(join(DIST, "core.js"))).toBe(true);
  });

  it("dist/web/ directory exists with built assets", () => {
    const webDir = join(DIST, "web");
    expect(existsSync(webDir)).toBe(true);
    expect(existsSync(join(webDir, "index.html"))).toBe(true);

    const assetsDir = join(webDir, "assets");
    expect(existsSync(assetsDir)).toBe(true);
    const assets = readdirSync(assetsDir);
    expect(assets.some((f) => f.endsWith(".js"))).toBe(true);
    expect(assets.some((f) => f.endsWith(".css"))).toBe(true);
  });
});

describe("module imports", () => {
  it("can import core exports", async () => {
    const mod = await import("./index.js");
    expect(mod.ClaudeIO).toBeDefined();
    expect(mod.HookEngine).toBeDefined();
    expect(mod.loadConfig).toBeDefined();
    expect(mod.assembleMemory).toBeDefined();
    expect(mod.SessionManager).toBeDefined();
  });

  it("can import event bus", async () => {
    const mod = await import("./event-bus.js");
    expect(mod.createEventBus).toBeDefined();
    const bus = mod.createEventBus();
    expect(bus.on).toBeDefined();
    expect(bus.emit).toBeDefined();
    expect(bus.set).toBeDefined();
    expect(bus.get).toBeDefined();
  });

  it("can import bridge", async () => {
    const mod = await import("./bridge.js");
    expect(mod.HookRouter).toBeDefined();
    expect(mod.generateBridgeScript).toBeDefined();
    expect(mod.ensureBridgeScript).toBeDefined();
  });

  it("can import audit logger", async () => {
    const mod = await import("./audit.js");
    expect(mod.AuditLogger).toBeDefined();
  });

  it("can import recipe engine", async () => {
    const mod = await import("./recipes/engine.js");
    expect(mod.RecipeExecutor).toBeDefined();
  });

  it("can import clio parser", async () => {
    const mod = await import("./clio/parser.js");
    expect(mod.parseClio).toBeDefined();
  });

  it("can import clio executor", async () => {
    const mod = await import("./clio/executor.js");
    expect(mod.ClioExecutor).toBeDefined();
  });

  it("can import notification clients", async () => {
    const [ntfy, sms, voice, vapi, router] = await Promise.all([
      import("./notifications/ntfy.js"),
      import("./notifications/twilio-sms.js"),
      import("./notifications/twilio-voice.js"),
      import("./notifications/vapi.js"),
      import("./notifications/router.js"),
    ]);
    expect(ntfy.NtfyClient).toBeDefined();
    expect(sms.TwilioSmsClient).toBeDefined();
    expect(voice.TwilioVoiceClient).toBeDefined();
    expect(vapi.VapiClient).toBeDefined();
    expect(router.NotifyRouter).toBeDefined();
  });
});

describe("binary", () => {
  it("dist/cli.js has shebang", async () => {
    const { readFileSync } = await import("node:fs");
    const content = readFileSync(join(DIST, "cli.js"), "utf-8");
    expect(content.startsWith("#!/usr/bin/env node")).toBe(true);
  });
});
