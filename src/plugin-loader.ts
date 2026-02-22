/**
 * Plugin loader — discovers, sorts, and composes Claudio plugins.
 */

import type { ClaudioPlugin, FlagDef } from "./plugin-api.js";

/** Import all builtin plugins */
export async function discoverBuiltins(): Promise<ClaudioPlugin[]> {
  const [terminal, sessionParser, jsonlWatcher, ralph, last, tmux, webServer, tuiCapture, recipeRunner, audit, hotReload, discord, carapaceGuard, notifications, nectar, workspace, ebpfCapture, autoRename, voiceCall, contextAwareness] = await Promise.all([
    import("./builtin/terminal.js"),
    import("./builtin/session-parser.js"),
    import("./builtin/jsonl-watcher.js"),
    import("./builtin/ralph.js"),
    import("./builtin/last.js"),
    import("./builtin/tmux-status.js"),
    import("./builtin/web-server.js"),
    import("./builtin/tui-capture.js"),
    import("./builtin/recipe-runner.js"),
    import("./builtin/audit.js"),
    import("./builtin/hot-reload.js"),
    import("./builtin/discord.js"),
    import("./builtin/carapace-guard.js"),
    import("./builtin/notifications.js"),
    import("./builtin/nectar.js"),
    import("./builtin/workspace.js"),
    import("./builtin/ebpf-capture.js"),
    import("./builtin/auto-rename.js"),
    import("./builtin/voice-call.js"),
    import("./builtin/context-awareness.js"),
  ]);
  return [
    terminal.default, sessionParser.default, jsonlWatcher.default, ralph.default, last.default,
    tmux.default, webServer.default, tuiCapture.default, recipeRunner.default,
    audit.default, hotReload.default, discord.default, carapaceGuard.default,
    notifications.default, nectar.default, workspace.default, ebpfCapture.default,
    autoRename.default, voiceCall.default, contextAwareness.default,
  ];
}

/**
 * Sort plugins by priority groups, then topological sort within groups.
 * Throws on circular dependencies.
 */
export function sortPlugins(plugins: ClaudioPlugin[]): ClaudioPlugin[] {
  // Group by priority
  const groups = new Map<number, ClaudioPlugin[]>();
  for (const p of plugins) {
    const pri = p.order?.priority ?? 0;
    let list = groups.get(pri);
    if (!list) { list = []; groups.set(pri, list); }
    list.push(p);
  }

  const sorted: ClaudioPlugin[] = [];
  const priorities = [...groups.keys()].sort((a, b) => a - b);

  for (const pri of priorities) {
    const group = groups.get(pri)!;
    sorted.push(...topoSort(group, plugins));
  }

  return sorted;
}

/** Topological sort within a priority group, respecting after/before across all plugins */
function topoSort(group: ClaudioPlugin[], all: ClaudioPlugin[]): ClaudioPlugin[] {
  const nameSet = new Set(group.map(p => p.name));
  const byName = new Map(all.map(p => [p.name, p]));

  // Build edges: A must come before B
  const edges = new Map<string, Set<string>>();
  for (const p of group) edges.set(p.name, new Set());

  for (const p of group) {
    // p.order.after = [x] means x must come before p (if x is in this group)
    for (const dep of p.order?.after ?? []) {
      if (nameSet.has(dep)) edges.get(dep)!.add(p.name);
    }
    // p.order.before = [x] means p must come before x (if x is in this group)
    for (const target of p.order?.before ?? []) {
      if (nameSet.has(target)) edges.get(p.name)!.add(target);
    }
    // Check cross-group before/after from OTHER plugins pointing at us
    for (const other of all) {
      if (other === p || !nameSet.has(other.name)) continue;
      if (other.order?.before?.includes(p.name)) {
        edges.get(other.name)!.add(p.name);
      }
      if (other.order?.after?.includes(p.name)) {
        edges.get(p.name)!.add(other.name);
      }
    }
  }

  // Kahn's algorithm
  const inDegree = new Map<string, number>();
  for (const name of nameSet) inDegree.set(name, 0);
  for (const [, targets] of edges) {
    for (const t of targets) {
      if (inDegree.has(t)) inDegree.set(t, inDegree.get(t)! + 1);
    }
  }

  // Start with zero in-degree, sorted alphabetically for determinism
  const queue = [...nameSet].filter(n => inDegree.get(n) === 0).sort();
  const result: ClaudioPlugin[] = [];

  while (queue.length > 0) {
    const name = queue.shift()!;
    result.push(byName.get(name)!);
    for (const target of edges.get(name) ?? []) {
      if (!inDegree.has(target)) continue;
      const deg = inDegree.get(target)! - 1;
      inDegree.set(target, deg);
      if (deg === 0) {
        // Insert sorted for deterministic order
        const idx = queue.findIndex(q => q > target);
        if (idx === -1) queue.push(target);
        else queue.splice(idx, 0, target);
      }
    }
  }

  if (result.length !== group.length) {
    const missing = [...nameSet].filter(n => !result.some(r => r.name === n));
    throw new Error(`Circular dependency among plugins: ${missing.join(", ")}`);
  }

  return result;
}

/** Build a Set of flag names claimed by plugins (for routing unclaimed to Claude) */
export function buildClaimedFlags(plugins: ClaudioPlugin[]): Set<string> {
  const claimed = new Set<string>();
  for (const p of plugins) {
    for (const f of p.flags ?? []) {
      claimed.add(f.name);
    }
  }
  return claimed;
}

/**
 * Parse args into per-plugin flag maps + remaining claude args.
 * Flags are matched by name from each plugin's FlagDef list.
 */
export function parsePluginFlags(
  args: string[],
  plugins: ClaudioPlugin[],
): { perPlugin: Map<string, Record<string, unknown>>; claudeArgs: string[] } {
  // Build lookup: flag name → { plugin name, FlagDef }
  const flagLookup = new Map<string, { plugin: string; def: FlagDef }>();
  for (const p of plugins) {
    for (const f of p.flags ?? []) {
      flagLookup.set(f.name, { plugin: p.name, def: f });
    }
  }

  // Initialize per-plugin with defaults
  const perPlugin = new Map<string, Record<string, unknown>>();
  for (const p of plugins) {
    const flags: Record<string, unknown> = {};
    for (const f of p.flags ?? []) {
      if (f.default !== undefined) flags[f.name] = f.default;
    }
    perPlugin.set(p.name, flags);
  }

  const claudeArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const entry = flagLookup.get(args[i]);
    if (entry) {
      const { plugin, def } = entry;
      const flags = perPlugin.get(plugin)!;
      if (def.type === "boolean") {
        flags[def.name] = true;
      } else if (args[i + 1] !== undefined) {
        const val = args[++i];
        flags[def.name] = def.type === "number" ? parseFloat(val) : val;
      }
    } else {
      claudeArgs.push(args[i]);
    }
  }

  return { perPlugin, claudeArgs };
}

/** Compose --help text from all active plugins */
export function composeHelp(plugins: ClaudioPlugin[], profiles: string[], defaultProfile: string): string {
  const sections: string[] = [];

  sections.push(`claudio — Claude's cooler Spanish cousin
PTY wrapper for Claude Code with profiles, hooks, and identity isolation.

Usage:
  claudio [options] [claude args...]

Options (--io-* shorthand, --claudio-* also works):
      --io-profile <name>        Use a specific profile (default: "${defaultProfile}")
      --io-clean                 Strip environment — only pass essential vars
      --io-as <identity>         Set identity for memory firewall
      --io-hooks <path>          Load hook config from file
      --io-no-plugins            Don't inject any local plugins
      --io-plugin-dir <path>     Add a plugin dir for this session only
      --io-name <name>           Name this instance (default: auto-generated, e.g. "goofy-sturgeon")
      --io-debug                 Log all bridge hook events to ~/.claudio/debug.log

  --set-default <name>    Set the default profile
  --list-profiles         List available profiles
  --help                  Show this help
  --claude-help           Show Claude Code's help`);

  // Plugin sections
  for (const p of plugins) {
    const lines: string[] = [];

    // Subcommands
    if (p.subcommands) {
      for (const [name, def] of Object.entries(p.subcommands)) {
        if (def.usage) {
          lines.push(def.usage);
        } else {
          lines.push(`  claudio ${name}`.padEnd(38) + def.description);
        }
      }
    }

    // Flags
    if (p.flags && p.flags.length > 0) {
      for (const f of p.flags) {
        const arg = f.type === "boolean" ? f.name : `${f.name} <${f.type}>`;
        lines.push(`  ${arg.padEnd(36)}${f.description}`);
      }
    }

    if (lines.length > 0) {
      sections.push(`\n${p.description} [${p.name}]:\n${lines.join("\n")}`);
    }
  }

  // Keybindings from all plugins
  const keybindings: string[] = [];
  for (const p of plugins) {
    for (const kb of p.keybindings ?? []) {
      keybindings.push(`  ${kb.label.padEnd(12)}${kb.description} [${p.name}]`);
    }
  }
  keybindings.push(`  ${"Ctrl+X".padEnd(12)}Clean exit [core]`);

  if (keybindings.length > 0) {
    sections.push(`\nKeybindings:\n${keybindings.join("\n")}`);
  }

  sections.push(`\nPlugin Management:
  claudio plugin list                  Show all plugins (official + local)
  claudio plugin add <path>            Add a plugin source or individual plugin
  claudio plugin remove <path|label>   Remove a source or plugin
  claudio plugin scan [path]           Preview what a source contains
  claudio plugin enable <name>         Re-enable a disabled plugin
  claudio plugin disable <name>        Disable a plugin by name`);

  sections.push(`\nProfiles: ${profiles.map(p => p === defaultProfile ? `${p} *` : p).join(", ")}
Config:   ~/.claudio/profiles.json

All other flags are passed through to claude.`);

  return sections.join("\n");
}
