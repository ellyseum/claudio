import { describe, it, expect } from "vitest";
import { stripAnsi, stripAnsiAll } from "./ansi.js";

describe("stripAnsi", () => {
  it("strips CSI sequences", () => {
    expect(stripAnsi("\x1b[31mhello\x1b[0m")).toBe("hello");
  });

  it("strips OSC sequences (BEL terminated)", () => {
    expect(stripAnsi("\x1b]0;title\x07content")).toBe("content");
  });

  it("strips OSC sequences (ST terminated)", () => {
    expect(stripAnsi("\x1b]0;title\x1b\\content")).toBe("content");
  });

  it("preserves newlines and tabs", () => {
    expect(stripAnsi("line1\nline2\ttab")).toBe("line1\nline2\ttab");
  });

  it("strips control characters", () => {
    expect(stripAnsi("a\x01b\x7fc")).toBe("abc");
  });
});

describe("stripAnsiAll", () => {
  it("strips everything including newlines", () => {
    expect(stripAnsiAll("\x1b[31mhello\n\tworld\x1b[0m")).toBe("helloworld");
  });

  it("returns empty for pure control sequences", () => {
    expect(stripAnsiAll("\x1b[31m\x1b[0m")).toBe("");
  });
});
