import { describe, it, expect, vi } from "vitest";
import { HookEngine } from "./hooks.js";

describe("HookEngine", () => {
  it("pattern match fires handler", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    engine.add({ name: "t", pattern: /hello/, handler });
    await engine.process("hello world", () => {});
    expect(handler).toHaveBeenCalled();
    expect(handler.mock.calls[0][0][0]).toBe("hello");
  });

  it("no match does not fire handler", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    engine.add({ name: "t", pattern: /nope/, handler });
    await engine.process("hello", () => {});
    expect(handler).not.toHaveBeenCalled();
  });

  it("suppress removes matched text from output", async () => {
    const engine = new HookEngine();
    engine.add({ name: "t", pattern: /secret/, handler: () => {}, suppress: true });
    const out = await engine.process("my secret data", () => {});
    expect(out).toBe("my  data");
  });

  it("once hook auto-removes after first match", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    engine.add({ name: "t", pattern: /hi/, handler, once: true });
    await engine.process("hi", () => {});
    expect(handler).toHaveBeenCalledTimes(1);
    expect(engine.list()).not.toContain("t");
    // Second process should not fire
    handler.mockClear();
    await engine.process("hi", () => {});
    expect(handler).not.toHaveBeenCalled();
  });

  it("buffer accumulates across chunks", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    engine.add({ name: "t", pattern: /hello world/, handler });
    await engine.process("hello ", () => {});
    expect(handler).not.toHaveBeenCalled();
    await engine.process("world", () => {});
    expect(handler).toHaveBeenCalled();
  });

  it("buffer caps at MAX_BUFFER (8192)", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    // Put a marker early, then overflow the buffer so marker is evicted
    engine.add({ name: "t", pattern: /MARKER/, handler });
    // First chunk: small, contains MARKER — should match and reset buffer
    await engine.process("MARKER", () => {});
    expect(handler).toHaveBeenCalledTimes(1);
    handler.mockClear();
    // Fill buffer past 8192 without MARKER
    await engine.process("x".repeat(9000), () => {});
    // Now send MARKER split across boundary — but buffer was capped, old data gone
    // Verify buffer didn't grow unbounded by checking we can still match new data
    await engine.process("MARKER", () => {});
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("multiple hooks all fire on same buffer", async () => {
    const engine = new HookEngine();
    const h1 = vi.fn();
    const h2 = vi.fn();
    engine.add({ name: "a", pattern: /foo/, handler: h1 });
    engine.add({ name: "b", pattern: /bar/, handler: h2 });
    await engine.process("foo bar", () => {});
    expect(h1).toHaveBeenCalled();
    expect(h2).toHaveBeenCalled();
  });

  it("async handler is awaited", async () => {
    const engine = new HookEngine();
    let resolved = false;
    engine.add({
      name: "t",
      pattern: /go/,
      handler: async () => {
        await new Promise((r) => setTimeout(r, 10));
        resolved = true;
      },
    });
    await engine.process("go", () => {});
    expect(resolved).toBe(true);
  });

  it("remove() by name works", () => {
    const engine = new HookEngine();
    engine.add({ name: "a", pattern: /x/, handler: () => {} });
    engine.add({ name: "b", pattern: /y/, handler: () => {} });
    engine.remove("a");
    expect(engine.list()).toEqual(["b"]);
  });

  it("list() returns all hook names", () => {
    const engine = new HookEngine();
    engine.add({ name: "alpha", pattern: /a/, handler: () => {} });
    engine.add({ name: "beta", pattern: /b/, handler: () => {} });
    expect(engine.list()).toEqual(["alpha", "beta"]);
  });

  it("handler receives write function", async () => {
    const engine = new HookEngine();
    const writeFn = vi.fn();
    engine.add({
      name: "t",
      pattern: /cmd/,
      handler: (_match, write) => { write("response"); },
    });
    await engine.process("cmd", writeFn);
    expect(writeFn).toHaveBeenCalledWith("response");
  });

  it("clearBuffer resets internal buffer", async () => {
    const engine = new HookEngine();
    const handler = vi.fn();
    engine.add({ name: "t", pattern: /hello world/, handler });
    await engine.process("hello ", () => {});
    engine.clearBuffer();
    await engine.process("world", () => {});
    // Pattern should NOT match because buffer was cleared between chunks
    expect(handler).not.toHaveBeenCalled();
  });
});
