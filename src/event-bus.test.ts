import { describe, it, expect, vi } from "vitest";
import { createEventBus } from "./event-bus.js";

describe("EventBus", () => {
  it("get/set roundtrip", () => {
    const bus = createEventBus();
    bus.set("foo", 42);
    expect(bus.get("foo")).toBe(42);
  });

  it("get returns undefined for missing key", () => {
    const bus = createEventBus();
    expect(bus.get("nope")).toBeUndefined();
  });

  it("set overwrites previous value", () => {
    const bus = createEventBus();
    bus.set("k", "a");
    bus.set("k", "b");
    expect(bus.get("k")).toBe("b");
  });

  it("set undefined keeps key but value is undefined", () => {
    const bus = createEventBus();
    bus.set("k", "val");
    bus.set("k", undefined);
    expect(bus.get("k")).toBeUndefined();
  });

  it("emit fires listeners", () => {
    const bus = createEventBus();
    const fn = vi.fn();
    bus.on("evt", fn);
    bus.emit("evt", "payload");
    expect(fn).toHaveBeenCalledWith("payload");
  });

  it("emit with no data passes undefined", () => {
    const bus = createEventBus();
    const fn = vi.fn();
    bus.on("evt", fn);
    bus.emit("evt");
    expect(fn).toHaveBeenCalledWith(undefined);
  });

  it("off removes listener", () => {
    const bus = createEventBus();
    const fn = vi.fn();
    bus.on("evt", fn);
    bus.off("evt", fn);
    bus.emit("evt");
    expect(fn).not.toHaveBeenCalled();
  });

  it("off on non-existent event is safe", () => {
    const bus = createEventBus();
    expect(() => bus.off("nope", () => {})).not.toThrow();
  });

  it("multiple listeners on same event all fire", () => {
    const bus = createEventBus();
    const fn1 = vi.fn();
    const fn2 = vi.fn();
    bus.on("evt", fn1);
    bus.on("evt", fn2);
    bus.emit("evt", "x");
    expect(fn1).toHaveBeenCalledWith("x");
    expect(fn2).toHaveBeenCalledWith("x");
  });

  it("emit on event with no listeners is safe", () => {
    const bus = createEventBus();
    expect(() => bus.emit("nope")).not.toThrow();
  });

  it("getByPrefix returns matching keys only", () => {
    const bus = createEventBus();
    bus.set("session.id", "abc");
    bus.set("session.name", "main");
    bus.set("status.ralph", "idle");
    const result = bus.getByPrefix("session.");
    expect(result.size).toBe(2);
    expect(result.get("session.id")).toBe("abc");
    expect(result.get("session.name")).toBe("main");
  });

  it("getByPrefix returns empty map when no matches", () => {
    const bus = createEventBus();
    bus.set("other", "val");
    expect(bus.getByPrefix("nope.").size).toBe(0);
  });

  it("getByPrefix with empty prefix returns all keys", () => {
    const bus = createEventBus();
    bus.set("a", 1);
    bus.set("b", 2);
    expect(bus.getByPrefix("").size).toBe(2);
  });

  it("listeners are independent per event name", () => {
    const bus = createEventBus();
    const fn = vi.fn();
    bus.on("a", fn);
    bus.emit("b");
    expect(fn).not.toHaveBeenCalled();
  });
});
