/**
 * Clio parser unit tests.
 *
 * Tests the minimal YAML subset parser for .clio recipe playlists.
 */

import { describe, it, expect } from "vitest";
import { parseClio } from "./parser.js";

describe("parseClio", () => {
  it("parses a basic script with name and steps", () => {
    const result = parseClio(`
name: "Fix Auth Bug"
steps:
  - mode: bypass
  - model: opus
`);
    expect(result.name).toBe("Fix Auth Bug");
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].mode).toBe("bypass");
    expect(result.steps[1].model).toBe("opus");
  });

  it("parses name without quotes", () => {
    const result = parseClio(`name: My Script\nsteps:\n  - delay: 1`);
    expect(result.name).toBe("My Script");
  });

  it("parses multiline prompt with pipe syntax", () => {
    const result = parseClio(`
name: "Test"
steps:
  - prompt: |
      Fix the bug in auth.ts
      and add tests
`);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].prompt).toBe("Fix the bug in auth.ts\nand add tests");
  });

  it("parses step with multiple keys", () => {
    const result = parseClio(`
name: test
steps:
  - model: opus
    thinking: 3
`);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].model).toBe("opus");
    expect(result.steps[0].thinking).toBe(3);
  });

  it("parses wait step with timeout", () => {
    const result = parseClio(`
name: test
steps:
  - wait: idle
    timeout: 300
`);
    expect(result.steps[0].wait).toBe("idle");
    expect(result.steps[0].timeout).toBe(300);
  });

  it("parses boolean values", () => {
    const result = parseClio(`
name: test
steps:
  - ralph: true
    task: "Clean up TODOs"
  - interrupt: yes
`);
    expect(result.steps[0].ralph).toBe(true);
    expect(result.steps[0].task).toBe("Clean up TODOs");
    expect(result.steps[1].interrupt).toBe(true);
  });

  it("parses ralph false", () => {
    const result = parseClio(`
name: test
steps:
  - ralph: false
`);
    expect(result.steps[0].ralph).toBe(false);
  });

  it("parses approve/reject steps", () => {
    const result = parseClio(`
name: test
steps:
  - approve: plan
  - reject: tool
`);
    expect(result.steps[0].approve).toBe("plan");
    expect(result.steps[1].reject).toBe("tool");
  });

  it("parses delay step", () => {
    const result = parseClio(`
name: test
steps:
  - delay: 5
`);
    expect(result.steps[0].delay).toBe(5);
  });

  it("parses max_iterations", () => {
    const result = parseClio(`
name: test
steps:
  - ralph: true
    max_iterations: 10
`);
    expect(result.steps[0].max_iterations).toBe(10);
  });

  it("ignores comments", () => {
    const result = parseClio(`
# This is a comment
name: test
steps:
  # Another comment
  - mode: bypass
`);
    expect(result.name).toBe("test");
    expect(result.steps).toHaveLength(1);
  });

  it("handles empty content", () => {
    const result = parseClio("");
    expect(result.name).toBe("");
    expect(result.steps).toHaveLength(0);
  });

  it("handles content with no steps", () => {
    const result = parseClio("name: test\n");
    expect(result.name).toBe("test");
    expect(result.steps).toHaveLength(0);
  });

  it("handles trailing whitespace on steps:", () => {
    const result = parseClio(`name: test\nsteps: \n  - delay: 1`);
    expect(result.steps).toHaveLength(1);
  });

  it("handles multiple steps in sequence", () => {
    const result = parseClio(`
name: "Full workflow"
steps:
  - mode: bypass
  - model: opus
    thinking: 3
  - prompt: "Fix the bug"
  - wait: idle
    timeout: 120
  - ralph: true
`);
    expect(result.steps).toHaveLength(5);
    expect(result.steps[0].mode).toBe("bypass");
    expect(result.steps[1].model).toBe("opus");
    expect(result.steps[1].thinking).toBe(3);
    expect(result.steps[2].prompt).toBe("Fix the bug");
    expect(result.steps[3].wait).toBe("idle");
    expect(result.steps[3].timeout).toBe(120);
    expect(result.steps[4].ralph).toBe(true);
  });

  it("strips quotes from string values", () => {
    const result = parseClio(`
name: test
steps:
  - model: "opus"
  - prompt: 'Fix it'
`);
    expect(result.steps[0].model).toBe("opus");
    expect(result.steps[1].prompt).toBe("Fix it");
  });

  it("handles multiline prompt ending at EOF", () => {
    const result = parseClio(`name: test\nsteps:\n  - prompt: |\n      Hello world`);
    expect(result.steps[0].prompt).toBe("Hello world");
  });

  it("handles multiline with blank lines", () => {
    const result = parseClio(`
name: test
steps:
  - prompt: |
      Line one

      Line three
  - delay: 1
`);
    expect(result.steps[0].prompt).toContain("Line one");
    expect(result.steps[0].prompt).toContain("Line three");
    expect(result.steps).toHaveLength(2);
  });
});
