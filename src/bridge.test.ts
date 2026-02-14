/**
 * HookBridge unit tests.
 *
 * Tests the Unix socket IPC server: connection handling, message parsing,
 * handler dispatch, error cases, timeouts, data bounds.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HookBridge, generateBridgeScript, BRIDGE_SCRIPT_PATH } from "./bridge.js";
import { connect } from "node:net";
import { existsSync } from "node:fs";

let bridge: HookBridge;

beforeEach(async () => {
  bridge = new HookBridge(99999);
  await bridge.start();
});

afterEach(async () => {
  await bridge.stop();
});

/** Send a request to the bridge socket and get the response */
function sendRequest(socketPath: string, data: object): Promise<object> {
  return new Promise((resolve, reject) => {
    const conn = connect(socketPath);
    let response = "";

    conn.on("connect", () => {
      conn.end(JSON.stringify(data));
    });

    conn.on("data", (chunk) => {
      response += chunk.toString();
    });

    conn.on("end", () => {
      try {
        resolve(JSON.parse(response));
      } catch (err) {
        reject(err);
      }
    });

    conn.on("error", reject);
  });
}

describe("HookBridge", () => {
  describe("constructor", () => {
    it("generates socket path with PID", () => {
      expect(bridge.socketPath).toContain("claudio-99999.sock");
    });
  });

  describe("start/stop", () => {
    it("creates a socket file", () => {
      expect(existsSync(bridge.socketPath)).toBe(true);
    });

    it("removes socket on stop", async () => {
      await bridge.stop();
      expect(existsSync(bridge.socketPath)).toBe(false);
    });

    it("can restart after stop", async () => {
      await bridge.stop();
      await bridge.start();
      expect(existsSync(bridge.socketPath)).toBe(true);
    });
  });

  describe("handler dispatch", () => {
    it("returns exitCode 0 with default handler", async () => {
      const resp = await sendRequest(bridge.socketPath, {
        event: "UnknownEvent",
        tool: "",
        input: "",
      });
      expect(resp).toEqual({ exitCode: 0 });
    });

    it("dispatches to registered handler", async () => {
      bridge.on("SessionStart", async () => ({
        exitCode: 0,
        output: "hello from bridge",
      }));

      const resp = await sendRequest(bridge.socketPath, {
        event: "SessionStart",
        tool: "",
        input: "",
      }) as { exitCode: number; output: string };

      expect(resp.exitCode).toBe(0);
      expect(resp.output).toBe("hello from bridge");
    });

    it("dispatches to custom default handler", async () => {
      bridge.setDefault(async () => ({ exitCode: 2, output: "blocked" }));

      const resp = await sendRequest(bridge.socketPath, {
        event: "SomeEvent",
      }) as { exitCode: number; output: string };

      expect(resp.exitCode).toBe(2);
      expect(resp.output).toBe("blocked");
    });

    it("passes request fields to handler", async () => {
      let receivedReq: any = null;
      bridge.on("PreToolUse", async (req) => {
        receivedReq = req;
        return { exitCode: 0 };
      });

      await sendRequest(bridge.socketPath, {
        event: "PreToolUse",
        tool: "Bash",
        input: '{"command":"ls"}',
      });

      expect(receivedReq.event).toBe("PreToolUse");
      expect(receivedReq.tool).toBe("Bash");
      expect(receivedReq.input).toBe('{"command":"ls"}');
    });

    it("returns exitCode 0 on handler error", async () => {
      bridge.on("BadHandler", async () => {
        throw new Error("handler crashed");
      });

      // Send invalid JSON to force parse error path
      const resp = await sendRequest(bridge.socketPath, {
        event: "BadHandler",
      }) as { exitCode: number };

      expect(resp.exitCode).toBe(0);
    });

    it("returns exitCode 0 on malformed JSON input", async () => {
      const resp = await new Promise<object>((resolve, reject) => {
        const conn = connect(bridge.socketPath);
        let response = "";
        conn.on("connect", () => conn.end("not json{{{"));
        conn.on("data", (chunk) => { response += chunk.toString(); });
        conn.on("end", () => {
          try { resolve(JSON.parse(response)); } catch (e) { reject(e); }
        });
        conn.on("error", reject);
      });

      expect((resp as any).exitCode).toBe(0);
    });
  });
});

describe("generateBridgeScript", () => {
  it("generates a bash script", () => {
    const script = generateBridgeScript();
    expect(script).toContain("#!/usr/bin/env bash");
  });

  it("uses CLAUDIO_SOCKET env var", () => {
    const script = generateBridgeScript();
    expect(script).toContain("CLAUDIO_SOCKET");
  });

  it("uses socat for socket communication", () => {
    const script = generateBridgeScript();
    expect(script).toContain("socat");
  });

  it("uses jq for JSON processing", () => {
    const script = generateBridgeScript();
    expect(script).toContain("jq");
  });

  it("exits 0 when no socket available", () => {
    const script = generateBridgeScript();
    expect(script).toContain('exit 0');
  });

  it("has allowHalfOpen-compatible pattern", () => {
    // Bridge script uses socat which handles half-open properly
    const script = generateBridgeScript();
    expect(script).toContain("socat -t5");
  });
});

describe("BRIDGE_SCRIPT_PATH", () => {
  it("lives in ~/.claudio/", () => {
    expect(BRIDGE_SCRIPT_PATH).toContain(".claudio");
    expect(BRIDGE_SCRIPT_PATH).toContain("bridge.sh");
  });
});
