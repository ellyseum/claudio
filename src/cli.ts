#!/usr/bin/env node

import { ClaudeIO } from "./pty.js";
import { HookEngine } from "./hooks.js";
import { loadConfig } from "./config.js";
import { assembleMemory } from "./identity.js";
import { resolveProfile, listProfiles, setDefaultProfile } from "./profiles.js";
import { HookBridge, ensureBridgeScript } from "./bridge.js";
import { generateProfilePlugin } from "./plugin-gen.js";
import { createEventBus } from "./event-bus.js";
import { discoverBuiltins, sortPlugins, parsePluginFlags, composeHelp } from "./plugin-loader.js";
import { console as claudioConsole, setConsoleOptions } from "./console.js";
import type { ClaudioPlugin, PluginContext } from "./plugin-api.js";

async function main() {
  const rawArgs = process.argv.slice(2);

  // Plugin management subcommand (stays in core — manages Claude's plugins, not Claudio's)
  if (rawArgs[0] === "plugin") {
    await handlePluginCommand(rawArgs.slice(1));
    return;
  }

  // Normalize --io-* → --claudio-* throughout
  const args = rawArgs.map(a => a.startsWith("--io-") ? a.replace("--io-", "--claudio-") : a);

  // --- Info commands (exit early) ---
  if (args.includes("--help") || args.includes("-h")) {
    const plugins = sortPlugins(await discoverBuiltins());
    const { profiles, default: def } = await listProfiles();
    console.log(composeHelp(plugins, profiles, def));
    return;
  }
  if (args.includes("--claude-help")) {
    const { execFileSync } = await import("node:child_process");
    execFileSync("claude", ["--help"], { stdio: "inherit" });
    return;
  }
  if (args.includes("--list-profiles")) {
    const { profiles, default: def } = await listProfiles();
    for (const p of profiles) console.log(p === def ? `  ${p} (default)` : `  ${p}`);
    return;
  }
  const setDefaultIdx = args.indexOf("--set-default");
  if (setDefaultIdx !== -1) {
    const name = args[setDefaultIdx + 1];
    if (!name) { console.error("claudio: --set-default requires a profile name"); process.exit(1); }
    await setDefaultProfile(name);
    console.log(`Default profile set to "${name}"`);
    return;
  }

  // --- Extract core flags ---
  let configPath: string | undefined;
  let identity: string | undefined;
  let profile: string | undefined;
  let clean = false;
  let noPlugins = false;
  let debug = false;
  const cliPluginDirs: string[] = [];
  const remaining: string[] = [];

  // Enable console early so we can log startup
  setConsoleOptions({ verbose: false });

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--claudio-hooks" && args[i + 1]) { configPath = args[++i]; }
    else if (a === "--claudio-as" && args[i + 1]) { identity = args[++i]; }
    else if (a === "--claudio-profile" && args[i + 1]) { profile = args[++i]; }
    else if (a === "--claudio-clean") { clean = true; }
    else if (a === "--claudio-no-plugins") { noPlugins = true; }
    else if (a === "--claudio-debug") { debug = true; setConsoleOptions({ verbose: true }); }
    else if (a === "--claudio-plugin-dir" && args[i + 1]) { cliPluginDirs.push(args[++i]); }
    else { remaining.push(a); }
  }

  if (debug) claudioConsole.debug("Debug mode enabled");

  // --- Load and sort plugins ---
  const plugins = sortPlugins(await discoverBuiltins());
  claudioConsole.debug(`Loaded ${plugins.length} plugins`);
  const bus = createEventBus();
  const profileName = profile ?? "user";

  // Build shared PluginContext (write is late-bound)
  let claudeWrite: (data: string) => void = () => {};
  const pluginCtx: PluginContext = {
    write: (data) => claudeWrite(data),
    profile: profileName,
    pid: process.pid,
    cwd: process.cwd(),
    bus,
    flags: {},
    args: remaining,
  };

  // --- Route subcommands (before flag parsing — handler may rewrite args) ---
  let workingArgs = remaining;
  if (workingArgs.length > 0) {
    const verb = workingArgs[0];
    for (const p of plugins) {
      const sub = p.subcommands?.[verb];
      if (sub) {
        const result = await sub.handler(workingArgs.slice(1), pluginCtx);
        if (result === undefined) return; // handler exited
        workingArgs = result;
        break;
      }
    }
  }

  // --- Parse plugin flags from remaining args ---
  const { perPlugin, claudeArgs } = parsePluginFlags(workingArgs, plugins);
  pluginCtx.args = workingArgs;

  // --- Identity-filtered memory ---
  if (identity) await assembleMemory(identity, process.cwd());

  // --- Hook engine (user-defined hooks from config file) ---
  const hookEngine = new HookEngine();
  const config = await loadConfig(configPath);
  for (const hook of config.hooks) hookEngine.add(hook);

  // Capture resume ID from Claude's output (shown on session start)
  hookEngine.add({
    name: "capture-resume-id",
    pattern: /Resuming (?:session|conversation)[:\s]+(\S+)/i,
    handler: async (match) => {
      bus.set("session.resumeId", match[1]);
      bus.emit("status");
    },
  });

  // --- Profile resolution ---
  const resolved = await resolveProfile(profile, clean || undefined);
  bus.set("profile.ralph", resolved.ralph ?? {});

  // --- Bridge (unix socket IPC) ---
  const bridge = new HookBridge();
  if (debug) bridge.setDebug(true);
  await bridge.start();
  claudioConsole.debug(`Bridge started on ${bridge.socketPath}`);

  const bridgeScriptPath = await ensureBridgeScript();
  const tempPluginDir = await generateProfilePlugin(profileName, bridgeScriptPath);

  // Core bridge handler
  bridge.on("SessionStart", async () => ({
    exitCode: 0,
    output: `Hola, soy Claudio. Bridge hooks are live for profile "${profileName}". Socket: ${bridge.socketPath}`,
  }));

  // Register plugin bridge handlers
  for (const p of plugins) {
    for (const [event, handler] of Object.entries(p.bridgeHandlers ?? {})) {
      bridge.on(event, handler);
    }
  }

  // --- Init plugins (in sorted order) ---
  // Each plugin gets its own context with frozen flags — shared reference
  // caused later plugins to overwrite earlier plugins' flags.
  const pluginContexts = new Map<string, PluginContext>();
  for (const p of plugins) {
    const flags = perPlugin.get(p.name) ?? {};
    const pCtx: PluginContext = { ...pluginCtx, flags };
    pluginContexts.set(p.name, pCtx);
    if (p.init) await p.init(pCtx);
  }

  // --- Build keybinding map from all plugins ---
  const keybindingMap = new Map<string, () => void>();
  for (const p of plugins) {
    for (const kb of p.keybindings ?? []) {
      keybindingMap.set(kb.key, kb.handler);
    }
  }

  // --- Build env and resolve Claude plugins ---
  const extraEnv: Record<string, string> = { ...resolved.env };
  extraEnv.CLAUDIO_SOCKET = bridge.socketPath;
  if (identity) extraEnv.CLAUDEIO_IDENTITY = identity;

  let pluginArgs: string[] = [];
  if (!noPlugins) {
    const { resolvePlugins, toPluginDirArgs } = await import("./plugins.js");
    const { active } = await resolvePlugins(cliPluginDirs);
    pluginArgs = toPluginDirArgs(active);
  }
  pluginArgs.push("--plugin-dir", tempPluginDir);

  const finalArgs = [...resolved.claudeArgs, ...pluginArgs, ...claudeArgs];

  // --- Spawn Claude PTY ---
  const claude = new ClaudeIO({
    args: finalArgs,
    cwd: process.cwd(),
    env: Object.keys(extraEnv).length > 0 ? extraEnv : undefined,
    clean: resolved.clean,
  });

  // Wire late-binding write
  claudeWrite = (data: string) => claude.write(data);

  // --- Wire stdin → keybindings → plugin.onStdin pipeline → PTY ---
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (data: Buffer) => {
    let str: string | null = data.toString();

    // Ctrl+X = clean exit (core, always first)
    if (str === "\x18") { claude.kill("SIGTERM"); return; }

    // Check plugin keybindings
    const kb = keybindingMap.get(str);
    if (kb) { kb(); return; }

    // Run through plugin onStdin pipeline
    for (const p of plugins) {
      if (!p.onStdin || str === null) break;
      str = p.onStdin(str);
    }

    if (str !== null) claude.write(str);
  });

  // --- Wire PTY → plugin.onStdout → hook engine → stdout ---
  claude.on("data", async (data: string) => {
    // Notify plugins
    for (const p of plugins) p.onStdout?.(data);

    // Run through hook engine (user-defined hooks)
    const output = await hookEngine.process(data, (inject: string) => claude.write(inject));
    if (output) process.stdout.write(output);
  });

  // --- Terminal resize ---
  process.stdout.on("resize", () => {
    claude.resize(process.stdout.columns || 80, process.stdout.rows || 24);
  });

  // --- Exit: reverse-order plugin.destroy → bridge.stop ---
  claude.on("exit", async (code: number) => {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);

    // Destroy plugins in reverse order
    for (let i = plugins.length - 1; i >= 0; i--) {
      await plugins[i].destroy?.();
    }

    await bridge.stop();
    claudioConsole.debug(`Exit code: ${code}`);
    process.exit(code);
  });

  // --- Signals ---
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      claudioConsole.info(`Received ${signal}`);
      claude.kill(signal);
    });
  }

  claude.spawn();
}

// --- Claude plugin management (stays in core) ---
async function handlePluginCommand(args: string[]): Promise<void> {
  const {
    loadPluginsConfig, resolvePlugins,
    addSource, addExplicitSource, addExplicitPlugin,
    removePlugin, disablePlugin, enablePlugin, scanSource,
  } = await import("./plugins.js");

  const verb = args[0];

  switch (verb) {
    case "add": {
      const isSource = args.includes("--source");
      const isPlugin = args.includes("--plugin");
      const labelIdx = args.indexOf("--label");
      const label = labelIdx !== -1 ? args[labelIdx + 1] : undefined;
      const targetPath = args.filter(
        a => a !== "--source" && a !== "--plugin" && a !== "--label" && a !== label
      )[1];
      if (!targetPath) { console.error("claudio plugin add: path required"); process.exit(1); }
      if (isSource) { await addExplicitSource(targetPath, label); console.log(`Added source: ${targetPath}`); }
      else if (isPlugin) { await addExplicitPlugin(targetPath, label); console.log(`Added plugin: ${targetPath}`); }
      else { const r = await addSource(targetPath, label); console.log(`Added ${r.type}: ${r.path} (${r.label})`); }
      break;
    }
    case "remove": {
      const target = args[1];
      if (!target) { console.error("claudio plugin remove: path or label required"); process.exit(1); }
      console.log(await removePlugin(target));
      break;
    }
    case "list": {
      const { active, disabled, official } = await resolvePlugins([]);
      const config = await loadPluginsConfig();
      console.log("\nOfficial (managed by Claude):");
      if (official.length === 0) console.log("  (none)");
      else for (const p of official) console.log(`  ${p.name.padEnd(28)} ${p.installPath}`);
      console.log("\nLocal sources:");
      if (config.sources.length === 0) console.log("  (none — use `claudio plugin add <path>`)");
      for (const source of config.sources) {
        const discovered = await scanSource(source.path);
        console.log(`  ${source.label ?? source.path}  ${source.path}`);
        if (discovered.length === 0) console.log("    (no plugins found)");
        else for (const p of discovered) {
          const status = config.disabled.includes(p.name) ? " [disabled]" : "";
          console.log(`    ${p.name.padEnd(26)} ${p.path}${status}`);
        }
      }
      console.log("\nIndividual plugins:");
      if (config.plugins.length === 0) console.log("  (none)");
      else for (const p of config.plugins) {
        const status = config.disabled.includes(p.label ?? "") ? " [disabled]" : "";
        console.log(`  ${(p.label ?? p.path).padEnd(28)} ${p.path}${status}`);
      }
      if (disabled.length > 0) console.log(`\nDisabled: ${disabled.map(d => d.name).join(", ")}`);
      console.log(`\n${active.length} plugin(s) will be injected on next spawn.`);
      break;
    }
    case "scan": {
      const target = args[1];
      if (target) {
        const discovered = await scanSource(target);
        if (discovered.length === 0) console.log(`No plugins found in ${target}`);
        else for (const p of discovered) console.log(`  ${p.name.padEnd(28)} ${p.path}`);
      } else {
        const config = await loadPluginsConfig();
        for (const source of config.sources) {
          console.log(`${source.label ?? source.path}:`);
          const discovered = await scanSource(source.path);
          if (discovered.length === 0) console.log("  (no plugins found)");
          else for (const p of discovered) console.log(`  ${p.name.padEnd(28)} ${p.path}`);
        }
      }
      break;
    }
    case "enable": {
      const name = args[1];
      if (!name) { console.error("claudio plugin enable: plugin name required"); process.exit(1); }
      await enablePlugin(name);
      console.log(`Enabled: ${name}`);
      break;
    }
    case "disable": {
      const name = args[1];
      if (!name) { console.error("claudio plugin disable: plugin name required"); process.exit(1); }
      await disablePlugin(name);
      console.log(`Disabled: ${name}`);
      break;
    }
    default:
      console.error(`Unknown plugin command: ${verb}`);
      console.log("Usage: claudio plugin [add|remove|list|scan|enable|disable]");
      process.exit(1);
  }
}

main().catch((err) => {
  claudioConsole.error(err.message);
  process.exit(1);
});
