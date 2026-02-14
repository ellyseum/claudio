/**
 * HookRouter + bridge script unit tests.
 *
 * Tests the pure handler dispatch (HookRouter) and the generated
 * Node.js bridge script content.
 */

import { describe, it, expect } from "vitest";
import { HookRouter, generateBridgeScript, BRIDGE_SCRIPT_PATH } from "./bridge.js";

describe("HookRouter", () => {
  describe("handleHook", () => {
    it("returns exitCode 0 with default handler", async () => {
      const router = new HookRouter();
      const resp = await router.handleHook("UnknownEvent", {
        event: "UnknownEvent",
        tool: "",
        input: "",
      });
      expect(resp).toEqual({ exitCode: 0 });
    });

    it("dispatches to registered handler", async () => {
      const router = new HookRouter();
      router.on("SessionStart", async () => ({
        exitCode: 0,
        output: "hello from router",
      }));

      const resp = await router.handleHook("SessionStart", {
        event: "SessionStart",
        tool: "",
        input: "",
      });

      expect(resp.exitCode).toBe(0);
      expect(resp.output).toBe("hello from router");
    });

    it("dispatches to custom default handler", async () => {
      const router = new HookRouter();
      router.setDefault(async () => ({ exitCode: 2, output: "blocked" }));

      const resp = await router.handleHook("SomeEvent", {
        event: "SomeEvent",
      });

      expect(resp.exitCode).toBe(2);
      expect(resp.output).toBe("blocked");
    });

    it("passes request fields to handler", async () => {
      const router = new HookRouter();
      let receivedReq: any = null;
      router.on("PreToolUse", async (req) => {
        receivedReq = req;
        return { exitCode: 0 };
      });

      await router.handleHook("PreToolUse", {
        event: "PreToolUse",
        tool: "Bash",
        input: '{"command":"ls"}',
      });

      expect(receivedReq.event).toBe("PreToolUse");
      expect(receivedReq.tool).toBe("Bash");
      expect(receivedReq.input).toBe('{"command":"ls"}');
    });

    it("returns exitCode 0 on handler error", async () => {
      const router = new HookRouter();
      router.on("BadHandler", async () => {
        throw new Error("handler crashed");
      });

      const resp = await router.handleHook("BadHandler", {
        event: "BadHandler",
      });

      expect(resp.exitCode).toBe(0);
    });

    it("overrides handler for same event", async () => {
      const router = new HookRouter();
      router.on("Test", async () => ({ exitCode: 0, output: "first" }));
      router.on("Test", async () => ({ exitCode: 0, output: "second" }));

      const resp = await router.handleHook("Test", { event: "Test" });
      expect(resp.output).toBe("second");
    });
  });
});

describe("generateBridgeScript", () => {
  it("generates a Node.js script", () => {
    const script = generateBridgeScript();
    expect(script).toContain("#!/usr/bin/env node");
  });

  it("uses CLAUDIO_HOOK_URL env var", () => {
    const script = generateBridgeScript();
    expect(script).toContain("CLAUDIO_HOOK_URL");
  });

  it("uses CLAUDIO_HOOK_TOKEN env var", () => {
    const script = generateBridgeScript();
    expect(script).toContain("CLAUDIO_HOOK_TOKEN");
  });

  it("uses native fetch (no socat, no curl, no jq)", () => {
    const script = generateBridgeScript();
    expect(script).toContain("fetch(");
    expect(script).not.toContain("socat");
    expect(script).not.toContain("curl");
    expect(script).not.toContain("jq");
  });

  it("exits 0 when no URL available", () => {
    const script = generateBridgeScript();
    expect(script).toContain("if (!url) process.exit(0)");
  });

  it("wraps SessionStart output in hookSpecificOutput", () => {
    const script = generateBridgeScript();
    expect(script).toContain("hookSpecificOutput");
    expect(script).toContain("hookEventName");
    expect(script).toContain("additionalContext");
  });

  it("uses AbortSignal.timeout for 5s timeout", () => {
    const script = generateBridgeScript();
    expect(script).toContain("AbortSignal.timeout(5000)");
  });

  it("encodes event name in URL", () => {
    const script = generateBridgeScript();
    expect(script).toContain("encodeURIComponent(event)");
  });
});

describe("BRIDGE_SCRIPT_PATH", () => {
  it("lives in ~/.claudio/", () => {
    expect(BRIDGE_SCRIPT_PATH).toContain(".claudio");
    expect(BRIDGE_SCRIPT_PATH).toContain("bridge.js");
  });
});
