#!/usr/bin/env node

import { ClaudeIO } from "./pty.js";
import { HookEngine, Hook } from "./hooks.js";
import { loadConfig } from "./config.js";
import { assembleMemory } from "./identity.js";
import { resolveProfile, listProfiles, setDefaultProfile, injectBridgeHooks } from "./profiles.js";
import { HookBridge, generateBridgeScript } from "./bridge.js";
import { writeFile, chmod } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

function printHelp() {
  const { profiles, default: def } = { profiles: [], default: "user" }; // sync placeholder
  console.log(`
claudio — Claude's cooler Spanish cousin
PTY wrapper for Claude Code with profiles, hooks, and identity isolation.

Usage:
  claudio [options] [claude args...]

Claudio Options:
  -p, --profile <name>   Use a specific profile (default: "${def}")
  --clean                 Strip environment — only pass essential vars
  --as <identity>         Set identity for memory firewall
  --hooks <path>          Load hook config from file

  --set-default <name>    Set the default profile
  --list-profiles         List available profiles
  --help                  Show this help
  --claude-help           Show Claude Code's help

Config: ~/.claudio/profiles.json

All other flags are passed through to claude.
`);
}

async function main() {
  const args = process.argv.slice(2);

  // Plugin management subcommand
  if (args[0] === "plugin") {
    await handlePluginCommand(args.slice(1));
    return;
  }

  // Handle claudio-only commands before parsing everything
  if (args.includes("--help") || args.includes("-h")) {
    const { profiles, default: def } = await listProfiles();
    console.log(`
claudio — Claude's cooler Spanish cousin
PTY wrapper for Claude Code with profiles, hooks, and identity isolation.

Usage:
  claudio [options] [claude args...]

Claudio Options:
  -p, --profile <name>   Use a specific profile (default: "${def}")
      --clean             Strip environment — only pass essential vars
      --as <identity>     Set identity for memory firewall
      --hooks <path>      Load hook config from file
      --no-plugins        Don't inject any local plugins
      --plugin-dir <path> Add a plugin dir for this session only

  --set-default <name>    Set the default profile
  --list-profiles         List available profiles
  --help                  Show this help
  --claude-help           Show Claude Code's help

Plugin Management:
  claudio plugin list                  Show all plugins (official + local)
  claudio plugin add <path>            Add a plugin source or individual plugin
  claudio plugin remove <path|label>   Remove a source or plugin
  claudio plugin scan [path]           Preview what a source contains
  claudio plugin enable <name>         Re-enable a disabled plugin
  claudio plugin disable <name>        Disable a plugin by name

Profiles: ${profiles.map(p => p === def ? `${p} *` : p).join(", ")}
Config:   ~/.claudio/profiles.json

All other flags are passed through to claude.
`);
    return;
  }

  if (args.includes("--claude-help")) {
    const { execFileSync } = await import("node:child_process");
    execFileSync("claude", ["--help"], { stdio: "inherit" });
    return;
  }

  if (args.includes("--list-profiles")) {
    const { profiles, default: def } = await listProfiles();
    for (const p of profiles) {
      console.log(p === def ? `  ${p} (default)` : `  ${p}`);
    }
    return;
  }

  const setDefaultIdx = args.indexOf("--set-default");
  if (setDefaultIdx !== -1) {
    const name = args[setDefaultIdx + 1];
    if (!name) {
      console.error("claudio: --set-default requires a profile name");
      process.exit(1);
    }
    await setDefaultProfile(name);
    console.log(`Default profile set to "${name}"`);
    return;
  }

  // Separate claudeio flags from claude args
  let configPath: string | undefined;
  let identity: string | undefined;
  let profile: string | undefined;
  let clean = false;
  let noPlugins = false;
  const cliPluginDirs: string[] = [];
  const claudeArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--hooks" && args[i + 1]) {
      configPath = args[++i];
    } else if (args[i] === "--as" && args[i + 1]) {
      identity = args[++i];
    } else if ((args[i] === "--profile" || args[i] === "-p") && args[i + 1]) {
      profile = args[++i];
    } else if (args[i] === "--clean") {
      clean = true;
    } else if (args[i] === "--no-plugins") {
      noPlugins = true;
    } else if (args[i] === "--plugin-dir" && args[i + 1]) {
      cliPluginDirs.push(args[++i]);
    } else {
      claudeArgs.push(args[i]);
    }
  }

  // Assemble identity-filtered memory if in a claudorepo
  if (identity) {
    await assembleMemory(identity, process.cwd());
  }

  // Load hook config
  const hookEngine = new HookEngine();
  const config = await loadConfig(configPath);
  for (const hook of config.hooks) {
    hookEngine.add(hook);
  }

  // Built-in: Claudio startup greeting
  hookEngine.add({
    name: "claudio-greeting",
    pattern: /❯|>\s*$/,
    once: true,
    handler: (_match, write) => {
      // Small delay to let Claude fully render before injecting
      setTimeout(() => {
        write("Hey claude it's me your spanish cousin, claudio (ClaudeIO, a PTY wrapper for Claude). Everything should work smoothly but if for some reason you are having issues, let us know.\n");
      }, 500);
    },
  });

  // Resolve profile env vars (always runs — uses default profile when none specified)
  const resolved = await resolveProfile(profile, clean || undefined);

  // Start the hook bridge (unix socket for Claude's hooks to call back to claudio)
  const bridge = new HookBridge();
  await bridge.start();

  // Write the bridge script and inject hooks into Claude's settings
  const bridgeScriptPath = path.join(os.tmpdir(), `claudio-hook-${process.pid}`);
  await writeFile(bridgeScriptPath, generateBridgeScript(bridge.socketPath));
  await chmod(bridgeScriptPath, 0o755);

  // If we have a profile config dir, inject bridge hooks into settings.json
  const profileName = profile ?? (typeof (await import("./profiles.js")).listProfiles === "function"
    ? (await (await import("./profiles.js")).listProfiles()).default
    : "user");
  if (resolved.env.CLAUDE_CONFIG_DIR) {
    await injectBridgeHooks(profileName, bridgeScriptPath);
  }

  // Register a default bridge handler that logs and allows
  bridge.setDefault(async (req) => {
    return { exitCode: 0 };
  });

  // Build env for the spawned process
  const extraEnv: Record<string, string> = { ...resolved.env };
  if (identity) extraEnv.CLAUDEIO_IDENTITY = identity;

  // Resolve plugins and inject --plugin-dir flags
  let pluginArgs: string[] = [];
  if (!noPlugins) {
    const { resolvePlugins, toPluginDirArgs } = await import("./plugins.js");
    const { active } = await resolvePlugins(cliPluginDirs);
    pluginArgs = toPluginDirArgs(active);
  }

  // Profile args go first, then plugins, CLI args override (later flags win in claude)
  const finalArgs = [...resolved.claudeArgs, ...pluginArgs, ...claudeArgs];

  const claude = new ClaudeIO({
    args: finalArgs,
    cwd: process.cwd(),
    env: Object.keys(extraEnv).length > 0 ? extraEnv : undefined,
    clean: resolved.clean,
  });

  // Wire stdin → PTY
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  process.stdin.on("data", (data: Buffer) => {
    claude.write(data.toString());
  });

  // Wire PTY → hook engine → stdout
  claude.on("data", async (data: string) => {
    const output = await hookEngine.process(data, (inject: string) => {
      claude.write(inject);
    });
    if (output) {
      process.stdout.write(output);
    }
  });

  // Handle terminal resize
  process.stdout.on("resize", () => {
    claude.resize(
      process.stdout.columns || 80,
      process.stdout.rows || 24
    );
  });

  // Handle exit — clean up bridge
  claude.on("exit", async (code: number) => {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    await bridge.stop();
    try { const { unlink } = await import("node:fs/promises"); await unlink(bridgeScriptPath); } catch {}
    process.exit(code);
  });

  // Handle signals
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      claude.kill(signal);
    });
  }

  claude.spawn();
}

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
        a => a !== "--source" && a !== "--plugin" &&
             a !== "--label" && a !== label
      )[1];

      if (!targetPath) {
        console.error("claudio plugin add: path required");
        process.exit(1);
      }

      if (isSource) {
        await addExplicitSource(targetPath, label);
        console.log(`Added source: ${targetPath}`);
      } else if (isPlugin) {
        await addExplicitPlugin(targetPath, label);
        console.log(`Added plugin: ${targetPath}`);
      } else {
        const result = await addSource(targetPath, label);
        console.log(`Added ${result.type}: ${result.path} (${result.label})`);
      }
      break;
    }

    case "remove": {
      const target = args[1];
      if (!target) {
        console.error("claudio plugin remove: path or label required");
        process.exit(1);
      }
      const msg = await removePlugin(target);
      console.log(msg);
      break;
    }

    case "list": {
      const { active, disabled, official } = await resolvePlugins([]);
      const config = await loadPluginsConfig();

      console.log("\nOfficial (managed by Claude):");
      if (official.length === 0) {
        console.log("  (none)");
      } else {
        for (const p of official) {
          console.log(`  ${p.name.padEnd(28)} ${p.installPath}`);
        }
      }

      console.log("\nLocal sources:");
      if (config.sources.length === 0) {
        console.log("  (none — use `claudio plugin add <path>`)");
      }
      for (const source of config.sources) {
        const discovered = await scanSource(source.path);
        console.log(`  ${source.label ?? source.path}  ${source.path}`);
        if (discovered.length === 0) {
          console.log("    (no plugins found)");
        } else {
          for (const p of discovered) {
            const isDisabled = config.disabled.includes(p.name);
            const status = isDisabled ? " [disabled]" : "";
            console.log(`    ${p.name.padEnd(26)} ${p.path}${status}`);
          }
        }
      }

      console.log("\nIndividual plugins:");
      if (config.plugins.length === 0) {
        console.log("  (none)");
      } else {
        for (const p of config.plugins) {
          const isDisabled = config.disabled.includes(p.label ?? "");
          const status = isDisabled ? " [disabled]" : "";
          console.log(`  ${(p.label ?? p.path).padEnd(28)} ${p.path}${status}`);
        }
      }

      if (disabled.length > 0) {
        console.log(`\nDisabled: ${disabled.map(d => d.name).join(", ")}`);
      }

      const totalActive = active.length;
      console.log(`\n${totalActive} plugin(s) will be injected on next spawn.`);
      break;
    }

    case "scan": {
      const target = args[1];
      if (target) {
        const discovered = await scanSource(target);
        if (discovered.length === 0) {
          console.log(`No plugins found in ${target}`);
        } else {
          for (const p of discovered) {
            console.log(`  ${p.name.padEnd(28)} ${p.path}`);
          }
        }
      } else {
        const config = await loadPluginsConfig();
        for (const source of config.sources) {
          console.log(`${source.label ?? source.path}:`);
          const discovered = await scanSource(source.path);
          if (discovered.length === 0) {
            console.log("  (no plugins found)");
          } else {
            for (const p of discovered) {
              console.log(`  ${p.name.padEnd(28)} ${p.path}`);
            }
          }
        }
      }
      break;
    }

    case "enable": {
      const name = args[1];
      if (!name) {
        console.error("claudio plugin enable: plugin name required");
        process.exit(1);
      }
      await enablePlugin(name);
      console.log(`Enabled: ${name}`);
      break;
    }

    case "disable": {
      const name = args[1];
      if (!name) {
        console.error("claudio plugin disable: plugin name required");
        process.exit(1);
      }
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
  console.error("claudeio:", err.message);
  process.exit(1);
});
