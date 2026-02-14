import { describe, it, expect } from "vitest";
import {
  sortPlugins,
  buildClaimedFlags,
  parsePluginFlags,
  composeHelp,
} from "./plugin-loader.js";
import type { ClaudioPlugin } from "./plugin-api.js";

function makePlugin(name: string, overrides: Partial<ClaudioPlugin> = {}): ClaudioPlugin {
  return { name, description: `${name} plugin`, ...overrides };
}

describe("sortPlugins", () => {
  it("priority ordering (lower first)", () => {
    const plugins = [
      makePlugin("c", { order: { priority: 10 } }),
      makePlugin("a", { order: { priority: -5 } }),
      makePlugin("b", { order: { priority: 0 } }),
    ];
    const sorted = sortPlugins(plugins);
    expect(sorted.map((p) => p.name)).toEqual(["a", "b", "c"]);
  });

  it("default priority is 0", () => {
    const plugins = [
      makePlugin("z"),
      makePlugin("a", { order: { priority: 0 } }),
    ];
    const sorted = sortPlugins(plugins);
    // Same priority, alphabetical
    expect(sorted.map((p) => p.name)).toEqual(["a", "z"]);
  });

  it("topological sort: after constraint", () => {
    const plugins = [
      makePlugin("b", { order: { after: ["a"] } }),
      makePlugin("a"),
    ];
    const sorted = sortPlugins(plugins);
    expect(sorted.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("topological sort: before constraint", () => {
    const plugins = [
      makePlugin("b"),
      makePlugin("a", { order: { before: ["b"] } }),
    ];
    const sorted = sortPlugins(plugins);
    expect(sorted.map((p) => p.name)).toEqual(["a", "b"]);
  });

  it("circular dependency throws", () => {
    const plugins = [
      makePlugin("a", { order: { after: ["b"] } }),
      makePlugin("b", { order: { after: ["a"] } }),
    ];
    expect(() => sortPlugins(plugins)).toThrow(/Circular dependency/);
  });

  it("mixed priorities and topo constraints", () => {
    const plugins = [
      makePlugin("d", { order: { priority: 1 } }),
      makePlugin("b", { order: { priority: 0, after: ["a"] } }),
      makePlugin("a", { order: { priority: 0 } }),
      makePlugin("c", { order: { priority: 1, before: ["d"] } }),
    ];
    const sorted = sortPlugins(plugins);
    // Priority 0: a, b (b after a). Priority 1: c, d (c before d).
    expect(sorted.map((p) => p.name)).toEqual(["a", "b", "c", "d"]);
  });
});

describe("buildClaimedFlags", () => {
  it("collects all flag names", () => {
    const plugins = [
      makePlugin("a", { flags: [{ name: "--verbose", description: "", type: "boolean" }] }),
      makePlugin("b", { flags: [{ name: "--port", description: "", type: "number" }] }),
    ];
    const claimed = buildClaimedFlags(plugins);
    expect(claimed.has("--verbose")).toBe(true);
    expect(claimed.has("--port")).toBe(true);
    expect(claimed.size).toBe(2);
  });

  it("empty flags = empty set", () => {
    expect(buildClaimedFlags([makePlugin("a")])).toEqual(new Set());
  });
});

describe("parsePluginFlags", () => {
  const plugins = [
    makePlugin("a", {
      flags: [
        { name: "--debug", description: "", type: "boolean" },
        { name: "--count", description: "", type: "number", default: 5 },
        { name: "--name", description: "", type: "string" },
      ],
    }),
  ];

  it("boolean flag parsed", () => {
    const { perPlugin } = parsePluginFlags(["--debug"], plugins);
    expect(perPlugin.get("a")!["--debug"]).toBe(true);
  });

  it("number flag parsed", () => {
    const { perPlugin } = parsePluginFlags(["--count", "10"], plugins);
    expect(perPlugin.get("a")!["--count"]).toBe(10);
  });

  it("string flag parsed", () => {
    const { perPlugin } = parsePluginFlags(["--name", "hello"], plugins);
    expect(perPlugin.get("a")!["--name"]).toBe("hello");
  });

  it("defaults applied when flag not present", () => {
    const { perPlugin } = parsePluginFlags([], plugins);
    expect(perPlugin.get("a")!["--count"]).toBe(5);
  });

  it("unclaimed flags pass through to claudeArgs", () => {
    const { claudeArgs } = parsePluginFlags(["--unknown", "val", "--debug"], plugins);
    expect(claudeArgs).toEqual(["--unknown", "val"]);
  });

  it("mixed claimed and unclaimed", () => {
    const { perPlugin, claudeArgs } = parsePluginFlags(
      ["--debug", "--other", "--count", "3"],
      plugins,
    );
    expect(perPlugin.get("a")!["--debug"]).toBe(true);
    expect(perPlugin.get("a")!["--count"]).toBe(3);
    expect(claudeArgs).toEqual(["--other"]);
  });
});

describe("composeHelp", () => {
  it("includes plugin flags and keybindings", () => {
    const plugins = [
      makePlugin("test", {
        flags: [{ name: "--foo", description: "Foo flag", type: "boolean" }],
        keybindings: [{ key: "\x12", label: "Ctrl+R", description: "Reload", handler: () => {} }],
      }),
    ];
    const help = composeHelp(plugins, ["default", "dev"], "default");
    expect(help).toContain("--foo");
    expect(help).toContain("Foo flag");
    expect(help).toContain("Ctrl+R");
    expect(help).toContain("Reload");
    expect(help).toContain("default *");
  });

  it("includes subcommands", () => {
    const plugins = [
      makePlugin("test", {
        subcommands: { mycmd: { description: "My command", handler: async () => {} } },
      }),
    ];
    const help = composeHelp(plugins, ["default"], "default");
    expect(help).toContain("mycmd");
    expect(help).toContain("My command");
  });
});
