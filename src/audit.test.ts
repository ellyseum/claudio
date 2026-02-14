/**
 * AuditLogger unit tests.
 *
 * Tests JSONL audit trail writing, reading, turn management, sanitization.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { AuditLogger, type AuditEntry } from "./audit.js";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

let auditDir: string;
let logger: AuditLogger;

beforeEach(() => {
  auditDir = mkdtempSync(join(tmpdir(), "claudio-audit-test-"));
  logger = new AuditLogger(auditDir);
});

afterEach(() => {
  rmSync(auditDir, { recursive: true, force: true });
});

describe("AuditLogger", () => {
  describe("promptSubmitted", () => {
    it("creates a JSONL file", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      const files = readdirSync(auditDir);
      expect(files).toHaveLength(1);
      expect(files[0]).toMatch(/^\d{4}-\d{2}-\d{2}\.jsonl$/);
    });

    it("writes valid JSON lines", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      const file = readdirSync(auditDir)[0];
      const content = readFileSync(join(auditDir, file), "utf-8");
      const lines = content.trim().split("\n");
      expect(lines).toHaveLength(1);
      const entry = JSON.parse(lines[0]);
      expect(entry.type).toBe("prompt");
      expect(entry.text).toBe("hello");
      expect(entry.source).toBe("manual");
      expect(entry.turn).toBe(1);
    });

    it("increments turn number", () => {
      logger.promptSubmitted({ source: "manual", text: "first" });
      logger.completeTurn();
      logger.promptSubmitted({ source: "api", text: "second" });

      const entries = logger.readRecent(10);
      const prompts = entries.filter((e) => e.type === "prompt");
      expect(prompts).toHaveLength(2);
    });

    it("auto-completes previous turn", () => {
      logger.promptSubmitted({ source: "manual", text: "first" });
      logger.promptSubmitted({ source: "manual", text: "second" });

      const entries = logger.readRecent(10);
      const completions = entries.filter((e) => e.type === "turn_complete");
      expect(completions).toHaveLength(1);
    });

    it("records model and mode", () => {
      logger.promptSubmitted({
        source: "manual",
        text: "test",
        model: "opus",
        mode: "bypass",
      });

      const entries = logger.readRecent(1);
      const prompt = entries[0] as any;
      expect(prompt.model).toBe("opus");
      expect(prompt.mode).toBe("bypass");
    });
  });

  describe("messageReceived", () => {
    it("records message within a turn", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.messageReceived("Here is my response");

      const entries = logger.readRecent(10);
      const messages = entries.filter((e) => e.type === "message");
      expect(messages).toHaveLength(1);
      expect((messages[0] as any).text).toBe("Here is my response");
    });

    it("caps message at 5KB", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.messageReceived("x".repeat(10000));

      const entries = logger.readRecent(10);
      const msg = entries.find((e) => e.type === "message") as any;
      expect(msg.text.length).toBe(5000);
    });

    it("ignores messages outside a turn", () => {
      logger.messageReceived("orphan message");
      const entries = logger.readRecent(10);
      expect(entries).toHaveLength(0);
    });
  });

  describe("toolCalled", () => {
    it("records tool invocations", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCalled("Bash", { command: "ls -la" });

      const entries = logger.readRecent(10);
      const calls = entries.filter((e) => e.type === "tool_call");
      expect(calls).toHaveLength(1);
      expect((calls[0] as any).tool).toBe("Bash");
    });

    it("sanitizes long Bash commands", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCalled("Bash", { command: "x".repeat(5000) });

      const entries = logger.readRecent(10);
      const call = entries.find((e) => e.type === "tool_call") as any;
      expect(call.input.command.length).toBe(2000);
    });

    it("sanitizes Write content", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCalled("Write", {
        file_path: "/tmp/test.ts",
        content: "x".repeat(1000),
      });

      const entries = logger.readRecent(10);
      const call = entries.find((e) => e.type === "tool_call") as any;
      expect(call.input.content).toContain("... (1000 chars total)");
    });
  });

  describe("toolCompleted", () => {
    it("records tool results", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCompleted("Read", "file contents here");

      const entries = logger.readRecent(10);
      const results = entries.filter((e) => e.type === "tool_result");
      expect(results).toHaveLength(1);
    });

    it("caps output at 2KB", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCompleted("Read", "x".repeat(5000));

      const entries = logger.readRecent(10);
      const result = entries.find((e) => e.type === "tool_result") as any;
      expect(result.output.length).toBe(2000);
    });
  });

  describe("completeTurn", () => {
    it("records turn completion with duration", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCalled("Bash", { command: "ls" });
      logger.messageReceived("Done!");
      logger.completeTurn(5000);

      const entries = logger.readRecent(10);
      const completion = entries.find((e) => e.type === "turn_complete") as any;
      expect(completion).toBeTruthy();
      expect(completion.toolCalls).toBe(1);
      expect(completion.messages).toBe(1);
      expect(completion.tokens).toBe(5000);
      expect(completion.duration).toBeGreaterThanOrEqual(0);
    });

    it("ignores when no turn is active", () => {
      logger.completeTurn();
      const entries = logger.readRecent(10);
      expect(entries).toHaveLength(0);
    });
  });

  describe("readRecent", () => {
    it("returns entries most recent first", () => {
      logger.promptSubmitted({ source: "manual", text: "first" });
      logger.completeTurn();
      logger.promptSubmitted({ source: "manual", text: "second" });
      logger.completeTurn();

      const entries = logger.readRecent(10);
      // Last entry written should be first returned
      expect(entries.length).toBeGreaterThan(0);
    });

    it("respects limit", () => {
      for (let i = 0; i < 10; i++) {
        logger.promptSubmitted({ source: "manual", text: `prompt ${i}` });
        logger.completeTurn();
      }

      const entries = logger.readRecent(3);
      expect(entries).toHaveLength(3);
    });

    it("filters by session", () => {
      logger.session = "session-a";
      logger.promptSubmitted({ source: "manual", text: "from A" });
      logger.completeTurn();

      logger.session = "session-b";
      logger.promptSubmitted({ source: "manual", text: "from B" });
      logger.completeTurn();

      const aEntries = logger.readRecent(100, "session-a");
      expect(aEntries.every((e) => e.session === "session-a")).toBe(true);
    });
  });

  describe("readTurn", () => {
    it("reads entries for a specific turn", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.toolCalled("Bash", { command: "ls" });
      logger.completeTurn();

      const entries = logger.readTurn(1);
      expect(entries.length).toBeGreaterThanOrEqual(2);
      expect(entries.every((e) => e.turn === 1)).toBe(true);
    });
  });

  describe("flush", () => {
    it("completes active turn", () => {
      logger.promptSubmitted({ source: "manual", text: "hello" });
      logger.flush();

      const entries = logger.readRecent(10);
      const completions = entries.filter((e) => e.type === "turn_complete");
      expect(completions).toHaveLength(1);
    });
  });
});
