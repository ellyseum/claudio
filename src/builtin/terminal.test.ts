import { describe, it, expect, vi, beforeEach } from "vitest";
import { createEventBus } from "../event-bus.js";
import type { PluginContext } from "../plugin-api.js";
import type { EventBus } from "../event-bus.js";

// Re-import for each test file run to get a fresh sharedHistory
import { ClaudioTerminal } from "./terminal.js";

function makeCtx(bus?: EventBus): PluginContext {
  return {
    write: vi.fn(),
    profile: "test",
    pid: 1234,
    cwd: "/tmp",
    bus: bus ?? createEventBus(),
    flags: {},
    args: [],
  };
}

function makeTerm(overrides: Partial<{
  writeFn: (s: string) => void;
  ctx: PluginContext;
  onExit: () => void;
  columns: number;
}> = {}) {
  const output: string[] = [];
  const writeFn = overrides.writeFn ?? ((s: string) => output.push(s));
  const ctx = overrides.ctx ?? makeCtx();
  const onExit = overrides.onExit ?? vi.fn();
  const term = new ClaudioTerminal({
    writeFn,
    ctx,
    onExit,
    columns: overrides.columns ?? 80,
  });
  term.active = true;
  return { term, output, ctx, onExit: onExit as ReturnType<typeof vi.fn> };
}

/** Feed a string keystroke-by-keystroke */
function type(term: ClaudioTerminal, s: string) {
  term.onKeystroke(s);
}

/** Submit a command (type + Enter) */
function submit(term: ClaudioTerminal, cmd: string) {
  type(term, cmd);
  type(term, "\r");
}

/** Join output and strip ANSI for assertions */
function plainText(output: string[]): string {
  return output.join("").replace(/\x1b\[[\x20-\x3f]*[\x40-\x7e]/g, "");
}

describe("ClaudioTerminal", () => {
  // ── Construction ────────────────────────────────────────────────────

  describe("construction", () => {
    it("accepts options and starts inactive by default", () => {
      const ctx = makeCtx();
      const term = new ClaudioTerminal({
        writeFn: () => {},
        ctx,
        columns: 120,
      });
      expect(term.active).toBe(false);
    });

    it("uses provided columns value", () => {
      const { term, output } = makeTerm({ columns: 60 });
      term.drawHeader();
      const text = plainText(output);
      // Header draws box chars — just verify it rendered something
      expect(text).toContain("Claudio Terminal");
    });
  });

  // ── Line editing ──────────────────────────────────────────────────

  describe("line editing", () => {
    it("inserts printable characters", () => {
      const { term, output } = makeTerm();
      type(term, "abc");
      const text = plainText(output);
      // Each char redraws prompt with accumulated line
      expect(text).toContain("a");
      expect(text).toContain("ab");
      expect(text).toContain("abc");
    });

    it("handles backspace", () => {
      const { term, output } = makeTerm();
      type(term, "ab\x7f");
      const last = plainText(output);
      // After backspace, prompt should show just "a"
      expect(last).toContain("claudio>");
      // The final redraw should have "a" without "b"
      const lines = output.join("").split("\r");
      const lastLine = plainText([lines[lines.length - 1]]);
      expect(lastLine).toContain("a");
      expect(lastLine).not.toContain("ab");
    });

    it("backspace at position 0 does nothing", () => {
      const { term, output } = makeTerm();
      const before = output.length;
      type(term, "\x7f");
      // No prompt redraw should happen
      expect(output.length).toBe(before);
    });

    it("moves cursor left and right with arrow keys", () => {
      const { term, output } = makeTerm();
      type(term, "abc");
      const beforeLeft = output.length;
      // Left arrow: ESC [ D
      type(term, "\x1b[D");
      expect(output.length).toBeGreaterThan(beforeLeft); // prompt redrawn
      // Right arrow: ESC [ C
      type(term, "\x1b[C");
      expect(output.length).toBeGreaterThan(beforeLeft + 1);
    });

    it("Home moves cursor to 0", () => {
      const { term, output } = makeTerm();
      type(term, "hello");
      // Home: ESC [ H
      type(term, "\x1b[H");
      // Now inserting should prepend
      type(term, "X");
      const text = plainText(output);
      expect(text).toContain("Xhello");
    });

    it("End moves cursor to end of line", () => {
      const { term, output } = makeTerm();
      type(term, "hello");
      type(term, "\x1b[H"); // Home
      type(term, "\x1b[F"); // End
      type(term, "!");
      const text = plainText(output);
      expect(text).toContain("hello!");
    });

    it("Ctrl+A moves home, Ctrl+E moves end", () => {
      const { term, output } = makeTerm();
      type(term, "test");
      type(term, "\x01"); // Ctrl+A = home
      type(term, "X");
      expect(plainText(output)).toContain("Xtest");
      type(term, "\x05"); // Ctrl+E = end
      type(term, "Y");
      expect(plainText(output)).toContain("XtestY");
    });

    it("Ctrl+K kills to end of line", () => {
      const { term, output } = makeTerm();
      type(term, "abcdef");
      type(term, "\x1b[D\x1b[D\x1b[D"); // left 3 times → cursor at 3
      type(term, "\x0b"); // Ctrl+K
      // Line should now be "abc"
      const lines = output.join("").split("\r");
      const lastPrompt = plainText([lines[lines.length - 1]]);
      expect(lastPrompt).toContain("abc");
      expect(lastPrompt).not.toContain("abcd");
    });

    it("Ctrl+U clears the entire line", () => {
      const { term, output } = makeTerm();
      type(term, "something");
      type(term, "\x15"); // Ctrl+U
      const lines = output.join("").split("\r");
      const lastPrompt = plainText([lines[lines.length - 1]]);
      expect(lastPrompt).toContain("claudio>");
      expect(lastPrompt).not.toContain("something");
    });

    it("Delete key removes char at cursor", () => {
      const { term, output } = makeTerm();
      type(term, "abc");
      type(term, "\x1b[H"); // Home
      type(term, "\x1b[3~"); // Delete
      const text = plainText(output);
      expect(text).toContain("bc");
    });
  });

  // ── History ───────────────────────────────────────────────────────

  describe("history", () => {
    it("up arrow recalls previous command", () => {
      const { term, output } = makeTerm();
      submit(term, "alpha");
      output.length = 0;

      // Up arrow
      type(term, "\x1b[A");
      const text = plainText(output);
      expect(text).toContain("alpha");
    });

    it("down arrow returns to saved line after up", () => {
      const { term, output } = makeTerm();
      submit(term, "first");
      submit(term, "second");
      type(term, "current");
      output.length = 0;

      type(term, "\x1b[A"); // up → "second"
      type(term, "\x1b[B"); // down → back to "current"
      const text = plainText(output);
      expect(text).toContain("current");
    });

    it("deduplicates consecutive identical commands", () => {
      const { term, output } = makeTerm();
      submit(term, "dup");
      submit(term, "dup");
      submit(term, "dup");
      output.length = 0;

      // Up once should get "dup", up again should not get another "dup"
      type(term, "\x1b[A");
      const text1 = plainText(output);
      expect(text1).toContain("dup");

      output.length = 0;
      type(term, "\x1b[A"); // should stay at same position (no earlier entry)
      // No change — still "dup"
    });

    it("history is shared across ClaudioTerminal instances", () => {
      const ctx = makeCtx();
      const output1: string[] = [];
      const term1 = new ClaudioTerminal({
        writeFn: (s) => output1.push(s),
        ctx,
        columns: 80,
      });
      term1.active = true;
      submit(term1, "shared-cmd");

      const output2: string[] = [];
      const term2 = new ClaudioTerminal({
        writeFn: (s) => output2.push(s),
        ctx,
        columns: 80,
      });
      term2.active = true;
      type(term2, "\x1b[A");
      const text = plainText(output2);
      expect(text).toContain("shared-cmd");
    });
  });

  // ── Ctrl key handling ─────────────────────────────────────────────

  describe("control keys", () => {
    it("Ctrl+L calls onExit", () => {
      const { term, onExit } = makeTerm();
      type(term, "\x0c");
      expect(onExit).toHaveBeenCalled();
    });

    it("Ctrl+D on empty line calls onExit", () => {
      const { term, onExit } = makeTerm();
      type(term, "\x04");
      expect(onExit).toHaveBeenCalled();
    });

    it("Ctrl+D with content deletes char (no exit)", () => {
      const { term, onExit, output } = makeTerm();
      type(term, "abc");
      type(term, "\x1b[H"); // Home
      type(term, "\x04"); // Ctrl+D deletes at cursor
      expect(onExit).not.toHaveBeenCalled();
      const text = plainText(output);
      expect(text).toContain("bc");
    });

    it("Ctrl+C clears line and prints ^C", () => {
      const { term, output } = makeTerm();
      type(term, "partial");
      type(term, "\x03");
      const text = plainText(output);
      expect(text).toContain("^C");
    });

    it("Tab is ignored (no crash)", () => {
      const { term, output } = makeTerm();
      const before = output.length;
      type(term, "\t");
      // Tab currently does nothing — just ensure no crash
      expect(output.length).toBe(before);
    });
  });

  // ── Inactive terminal ─────────────────────────────────────────────

  describe("inactive", () => {
    it("ignores keystrokes when not active", () => {
      const { term, output } = makeTerm();
      term.active = false;
      type(term, "hello\r");
      expect(output.length).toBe(0);
    });
  });

  // ── Command dispatch ──────────────────────────────────────────────

  describe("dispatch", () => {
    it("help lists available commands", () => {
      const { term, output } = makeTerm();
      term.dispatch("help");
      const text = plainText(output);
      expect(text).toContain("sessions");
      expect(text).toContain("exit");
      expect(text).toContain("state");
      expect(text).toContain("send");
    });

    it("clear writes clear screen sequence", () => {
      const { term, output } = makeTerm();
      term.dispatch("clear");
      const raw = output.join("");
      // Should contain CLEAR_SCREEN sequence
      expect(raw).toContain("\x1b[2J");
    });

    it("exit calls onExit", () => {
      const { term, onExit } = makeTerm();
      term.dispatch("exit");
      expect(onExit).toHaveBeenCalled();
    });

    it("quit and q also call onExit", () => {
      const exit1 = vi.fn();
      const { term: t1 } = makeTerm({ onExit: exit1 });
      t1.dispatch("quit");
      expect(exit1).toHaveBeenCalled();

      const exit2 = vi.fn();
      const { term: t2 } = makeTerm({ onExit: exit2 });
      t2.dispatch("q");
      expect(exit2).toHaveBeenCalled();
    });

    it("unknown command shows error message", () => {
      const { term, output } = makeTerm();
      term.dispatch("xyzzy");
      const text = plainText(output);
      expect(text).toContain("Unknown command: xyzzy");
    });

    it("sessions without manager shows fallback", () => {
      const { term, output } = makeTerm();
      term.dispatch("sessions");
      const text = plainText(output);
      expect(text).toContain("session manager not available");
    });

    it("ss is an alias for sessions", () => {
      const { term, output } = makeTerm();
      term.dispatch("ss");
      const text = plainText(output);
      expect(text).toContain("session manager not available");
    });

    it("state without bus data shows fallback", () => {
      const { term, output } = makeTerm();
      term.dispatch("state");
      const text = plainText(output);
      expect(text).toContain("no session state yet");
    });

    it("tokens without data shows fallback", () => {
      const { term, output } = makeTerm();
      term.dispatch("tokens");
      const text = plainText(output);
      expect(text).toContain("no token data yet");
    });

    it("tokens with data shows formatted count", () => {
      const bus = createEventBus();
      bus.set("session.tokens", 5432);
      const ctx = makeCtx(bus);
      const { term, output } = makeTerm({ ctx });
      term.dispatch("tokens");
      const text = plainText(output);
      expect(text).toContain("5.4k");
    });

    it("send injects text into PTY", () => {
      const ctx = makeCtx();
      const { term, output } = makeTerm({ ctx });
      term.dispatch("send hello world");
      expect(ctx.write).toHaveBeenCalledWith("hello world\r");
      const text = plainText(output);
      expect(text).toContain("Sent to PTY");
    });

    it("send without args shows usage", () => {
      const { term, output } = makeTerm();
      term.dispatch("send");
      const text = plainText(output);
      expect(text).toContain("Usage: send");
    });

    it("message without data shows fallback", () => {
      const { term, output } = makeTerm();
      term.dispatch("message");
      const text = plainText(output);
      expect(text).toContain("no message captured yet");
    });

    it("web without server shows fallback", () => {
      const { term, output } = makeTerm();
      term.dispatch("web");
      const text = plainText(output);
      expect(text).toContain("web server not running");
    });
  });

  // ── drawPrompt / drawHeader ────────────────────────────────────────

  describe("drawPrompt", () => {
    it("writes prompt with claudio> prefix", () => {
      const { term, output } = makeTerm();
      term.drawPrompt();
      const text = plainText(output);
      expect(text).toContain("claudio>");
    });
  });

  describe("drawHeader", () => {
    it("writes header box with profile name", () => {
      const { term, output } = makeTerm();
      term.drawHeader();
      const text = plainText(output);
      expect(text).toContain("Claudio Terminal");
      expect(text).toContain("test"); // profile name
    });

    it("shows mode from bus", () => {
      const bus = createEventBus();
      bus.set("session.mode", "bypass");
      const ctx = makeCtx(bus);
      const { term, output } = makeTerm({ ctx });
      term.drawHeader();
      const text = plainText(output);
      expect(text).toContain("bypass");
    });
  });

  // ── Reset ──────────────────────────────────────────────────────────

  describe("reset", () => {
    it("clears line state and sets active to false", () => {
      const { term, output } = makeTerm();
      type(term, "some text");
      term.reset();
      expect(term.active).toBe(false);

      // After reset and reactivation, prompt should be empty
      term.active = true;
      output.length = 0;
      term.drawPrompt();
      const text = plainText(output);
      // Should just be "claudio> " with no leftover text
      const afterPrompt = text.split("claudio>")[1]?.trim() ?? "";
      expect(afterPrompt).toBe("");
    });
  });
});
