import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { NectarClient, type NectarEvent } from "./client.js";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("NectarClient", () => {
  let dir: string;
  let client: NectarClient;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "nectar-test-"));
    client = new NectarClient(dir, 0); // 0 = no rotation
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function readEvents(): NectarEvent[] {
    const today = new Date().toISOString().slice(0, 10);
    const file = join(dir, `${today}.jsonl`);
    const content = readFileSync(file, "utf-8");
    return content
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  it("records a prompt event", () => {
    client.recordPrompt("hello world", { source: "manual" });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.prompt");
    expect(events[0].data.text).toBe("hello world");
    expect(events[0].data.source).toBe("manual");
    expect(events[0].trace_id).toBeTruthy();
    expect(events[0].session).toBe("main");
  });

  it("records a response event", () => {
    client.recordResponse("I can help with that");
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.response");
    expect(events[0].data.text).toBe("I can help with that");
  });

  it("records tool args without truncation", () => {
    const bigContent = "x".repeat(50_000);
    client.recordToolArgs("Write", {
      file_path: "/tmp/big-file.ts",
      content: bigContent,
    });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.tool_args");
    expect(events[0].data.tool).toBe("Write");
    const args = events[0].data.args as Record<string, unknown>;
    expect((args.content as string).length).toBe(50_000);
  });

  it("records tool result", () => {
    client.recordToolResult("Bash", { stdout: "hello", exitCode: 0 });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.tool_result");
    expect(events[0].data.tool).toBe("Bash");
  });

  it("records file change", () => {
    client.recordFileChange({
      path: "src/index.ts",
      action: "modified",
      diff: "--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new",
    });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.file_change");
    expect(events[0].data.action).toBe("modified");
  });

  it("records network event", () => {
    client.recordNetwork({
      pid: 1234,
      comm: "node",
      direction: "write",
      len: 512,
    });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.network");
    expect(events[0].data.pid).toBe(1234);
  });

  it("records process event", () => {
    client.recordProcess({ pid: 5678, comm: "git", action: "spawn" });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.process");
    expect(events[0].data.action).toBe("spawn");
  });

  it("records claim blocked event", () => {
    client.recordClaimBlocked({
      path: "src/api.ts",
      agentId: "agent-1",
      claimHolder: "agent-2",
    });
    const events = readEvents();
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("audit.claim_blocked");
    expect(events[0].data.claimHolder).toBe("agent-2");
  });

  it("maintains trace_id across events in same turn", () => {
    const traceId = client.newTrace();
    client.recordPrompt("test prompt");
    client.recordToolArgs("Read", { file_path: "/tmp/test" });
    client.recordToolResult("Read", { content: "file contents" });
    client.recordResponse("here is the file");

    const events = readEvents();
    expect(events).toHaveLength(4);
    for (const event of events) {
      expect(event.trace_id).toBe(traceId);
    }
  });

  it("newTrace generates different IDs", () => {
    const t1 = client.newTrace();
    client.recordPrompt("turn 1");
    const t2 = client.newTrace();
    client.recordPrompt("turn 2");

    expect(t1).not.toBe(t2);
    const events = readEvents();
    expect(events[0].trace_id).toBe(t1);
    expect(events[1].trace_id).toBe(t2);
  });

  it("tracks session ID", () => {
    client.session = "session-abc";
    client.recordPrompt("hello");
    const events = readEvents();
    expect(events[0].session).toBe("session-abc");
  });

  it("file rotation removes old files", () => {
    // Create a fake old file and backdate its mtime
    const oldDate = new Date(Date.now() - 60 * 86400_000).toISOString().slice(0, 10);
    const oldFile = join(dir, `${oldDate}.jsonl`);
    writeFileSync(oldFile, '{"old":true}\n');
    // Backdate the mtime so rotation catches it
    const { utimesSync } = require("node:fs");
    const oldTime = new Date(Date.now() - 60 * 86400_000);
    utimesSync(oldFile, oldTime, oldTime);

    // Create client with 30-day rotation
    const rotatingClient = new NectarClient(dir, 30);
    rotatingClient.recordPrompt("new event");

    // Old file should be gone
    const files = readdirSync(dir).filter((f: string) => f.endsWith(".jsonl"));
    expect(files.some((f: string) => f.startsWith(oldDate))).toBe(false);
    // Today's file should exist
    const today = new Date().toISOString().slice(0, 10);
    expect(files.some((f: string) => f.startsWith(today))).toBe(true);
  });

  it("swallows write errors gracefully", () => {
    // NectarClient constructor calls mkdirSync which can throw on bad paths.
    // The fire-and-forget guarantee is on recordPrompt/recordResponse etc.
    // Create a valid client but point it at a dir where writing will fail.
    const writeDir = mkdtempSync(join(tmpdir(), "nectar-write-"));
    const writeClient = new NectarClient(writeDir, 0);
    // Remove the directory so writes fail
    rmSync(writeDir, { recursive: true, force: true });
    // Should not throw — errors are swallowed
    expect(() => writeClient.recordPrompt("test")).not.toThrow();
    expect(() => writeClient.recordResponse("reply")).not.toThrow();
  });
});
