/**
 * Ralph plugin — auto-continue loop for Claudio.
 *
 * Wraps the existing RalphLoop class as a ClaudioPlugin.
 * Pushes status to the bus so other plugins (tmux-status) can observe.
 */

import { readFile } from "node:fs/promises";
import { RalphLoop } from "../ralph.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let ralph: RalphLoop | null = null;
let ctx: PluginContext | null = null;

const plugin: ClaudioPlugin = {
  name: "ralph",
  description: "Auto-Continue",

  subcommands: {
    ralph: {
      description: "Run prompts in sequence with auto-continue",
      usage: `  claudio ralph "t1" "t2" ...    Run prompts in sequence
  claudio ralph --file tasks.txt Run prompts from file`,
      async handler(args, _ctx) {
        const prompts: string[] = [];
        let file: string | undefined;
        const passThrough: string[] = [];

        for (let i = 0; i < args.length; i++) {
          if (args[i] === "--file" && args[i + 1]) {
            file = args[++i];
          } else if (
            args[i].startsWith("--claudio-") ||
            args[i].startsWith("--io-") ||
            args[i].startsWith("--ralph-")
          ) {
            passThrough.push(args[i]);
            if (args[i + 1] && !args[i + 1].startsWith("--")) {
              passThrough.push(args[++i]);
            }
          } else {
            prompts.push(args[i]);
          }
        }

        if (file) {
          const content = await readFile(file, "utf-8");
          const lines = content.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#"));
          prompts.push(...lines);
        }

        if (prompts.length === 0) {
          console.error("claudio ralph: provide prompts as arguments or via --file");
          process.exit(1);
        }

        // Stash the full queue on the bus for init() to pick up
        _ctx.bus.set("ralph.queue", prompts);

        // Rewrite args: --ralph + first prompt as task + passthrough flags
        return ["--ralph", prompts[0], ...passThrough];
      },
    },
  },

  flags: [
    { name: "--ralph", type: "boolean", description: "Enable auto-continue for this session", default: false },
    { name: "--ralph-timeout", type: "number", description: "Idle timeout before auto-continue (default: 3)" },
    { name: "--ralph-max", type: "number", description: "Max iterations before stopping (default: 50)" },
    { name: "--ralph-msg", type: "string", description: 'Custom continuation message (default: "continue")' },
    { name: "--ralph-tab", type: "boolean", description: "Use Tab+Enter instead of typing", default: false },
    { name: "--ralph-watch", type: "string", description: "Watch dir for file changes (default: cwd)" },
    { name: "--ralph-stale", type: "number", description: "Quit after N idle cycles with no changes (default: 3)" },
  ],

  keybindings: [
    {
      key: "\x12", // Ctrl+R
      label: "Ctrl+R",
      description: "Toggle auto-continue",
      handler() {
        if (!ctx) return;
        if (ralph) {
          ralph.toggle();
        } else {
          // Create ralph on-the-fly in continue mode
          ralph = new RalphLoop({}, (data: string) => ctx!.write(data));
          ralph.onStatus((active) => {
            const label = active ? "\x1b[32m[ralph] ON\x1b[0m" : "\x1b[33m[ralph] OFF\x1b[0m";
            process.stderr.write(`${label}\n`);
            pushStatus();
          });
          process.stderr.write("\x1b[32m[ralph] ON\x1b[0m\n");
          pushStatus();
          ralph.onOutput(); // start idle timer
        }
      },
    },
  ],

  async init(pluginCtx) {
    ctx = pluginCtx;
    const flags = pluginCtx.flags;
    const profileRalph = (pluginCtx.bus.get("profile.ralph") as Record<string, unknown>) ?? {};

    let enabled = (flags["--ralph"] as boolean) || false;
    if (!enabled && profileRalph.enabled) enabled = true;

    if (!enabled) return;

    const queue = (pluginCtx.bus.get("ralph.queue") as string[] | undefined) ?? [];
    // Find task: it's the arg right after --ralph if it's not a flag
    const ralphIdx = pluginCtx.args.indexOf("--ralph");
    let task: string | undefined;
    if (ralphIdx !== -1 && pluginCtx.args[ralphIdx + 1] && !pluginCtx.args[ralphIdx + 1].startsWith("--")) {
      task = pluginCtx.args[ralphIdx + 1];
    }

    ralph = new RalphLoop({
      task,
      prompts: queue.length > 0 ? queue : undefined,
      continueMsg: (flags["--ralph-msg"] as string) ?? (profileRalph.continueMsg as string),
      maxIterations: (flags["--ralph-max"] as number) ?? (profileRalph.maxIterations as number),
      idleTimeout: (flags["--ralph-timeout"] as number) ?? (profileRalph.idleTimeout as number),
      watchDir: (flags["--ralph-watch"] as string) ?? (profileRalph.watchDir as string),
      staleLimit: (flags["--ralph-stale"] as number) ?? (profileRalph.staleLimit as number),
      useTab: (flags["--ralph-tab"] as boolean) || (profileRalph.useTab as boolean) || false,
    }, (data: string) => pluginCtx.write(data));

    ralph.onStatus((active) => {
      const label = active ? "\x1b[32m[ralph] ON\x1b[0m" : "\x1b[33m[ralph] OFF\x1b[0m";
      process.stderr.write(`${label}\n`);
      pushStatus();
    });

    pushStatus();
  },

  async destroy() {
    if (ralph?.active) ralph.deactivate();
    ralph = null;
    ctx = null;
  },

  onStdin(data) {
    // Any user keystroke while ralph is active → deactivate
    if (ralph?.active) {
      ralph.deactivate();
    }
    return data; // pass through
  },

  onStdout(data) {
    if (!ralph) return;
    ralph.onOutput();

    // Push updated status on iteration change
    pushStatus();
  },

  bridgeHandlers: {
    async Notification(_req) {
      if (ralph?.active) {
        ralph.flagCompaction();
      }
      return { exitCode: 0 };
    },
  },
};

function pushStatus(): void {
  if (!ctx) return;
  const maxIterations = (ctx.flags["--ralph-max"] as number) ??
    ((ctx.bus.get("profile.ralph") as Record<string, unknown>)?.maxIterations as number) ?? 50;
  const continueMsg = (ctx.flags["--ralph-msg"] as string) ??
    ((ctx.bus.get("profile.ralph") as Record<string, unknown>)?.continueMsg as string) ?? "continue";

  ctx.bus.set("status.ralph", {
    active: ralph?.active ?? false,
    iteration: ralph?.iteration ?? 0,
    maxIterations,
    lastMsg: ralph?.active ? continueMsg : undefined,
  });
  ctx.bus.emit("status");
}

export default plugin;
