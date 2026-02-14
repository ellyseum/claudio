import { describe, it, expect } from "vitest";
import { esc } from "../src/esc.js";

describe("esc", () => {
  it("escapes angle brackets", () => {
    expect(esc("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  it("escapes ampersands", () => {
    expect(esc("A & B")).toBe("A &amp; B");
  });

  it("passes through quotes (textContent/innerHTML does not escape them)", () => {
    // The DOM textContent→innerHTML trick does NOT escape double quotes.
    // This is fine because esc() output goes into innerHTML where quotes aren't special.
    // The fallback regex path (no document) DOES escape them.
    expect(esc('"hello"')).toBe('"hello"');
  });

  it("returns empty string unchanged", () => {
    expect(esc("")).toBe("");
  });
});
