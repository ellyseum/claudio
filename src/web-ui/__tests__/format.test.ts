import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { timeAgo, formatSize } from "../src/format.js";

describe("timeAgo", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-02-14T12:00:00Z")); });
  afterEach(() => { vi.useRealTimers(); });

  it("returns 'just now' for < 1 minute", () => {
    expect(timeAgo(Date.now() - 30000)).toBe("just now");
  });

  it("returns minutes for < 60 minutes", () => {
    expect(timeAgo(Date.now() - 5 * 60000)).toBe("5m ago");
  });

  it("returns hours for < 24 hours", () => {
    expect(timeAgo(Date.now() - 3 * 3600000)).toBe("3h ago");
  });

  it("returns days for < 30 days", () => {
    expect(timeAgo(Date.now() - 7 * 86400000)).toBe("7d ago");
  });

  it("returns date string for >= 30 days", () => {
    const result = timeAgo(Date.now() - 60 * 86400000);
    // Should be a locale date string, not a relative format
    expect(result).not.toContain("ago");
  });

  it("returns 1m ago at exactly 60 seconds", () => {
    expect(timeAgo(Date.now() - 60000)).toBe("1m ago");
  });

  it("returns 1h ago at exactly 60 minutes", () => {
    expect(timeAgo(Date.now() - 3600000)).toBe("1h ago");
  });

  it("returns 1d ago at exactly 24 hours", () => {
    expect(timeAgo(Date.now() - 86400000)).toBe("1d ago");
  });
});

describe("formatSize", () => {
  it("formats bytes", () => {
    expect(formatSize(512)).toBe("512 B");
  });

  it("formats kilobytes", () => {
    expect(formatSize(2048)).toBe("2 KB");
  });

  it("formats megabytes", () => {
    expect(formatSize(1572864)).toBe("1.5 MB");
  });

  it("formats zero", () => {
    expect(formatSize(0)).toBe("0 B");
  });

  it("formats exactly 1 KB", () => {
    expect(formatSize(1024)).toBe("1 KB");
  });
});
