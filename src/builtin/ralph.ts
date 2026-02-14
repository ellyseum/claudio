/**
 * Ralph plugin — auto-continue loop for Claudio.
 *
 * Default mode: Tab to trigger Claude's autosuggestion, Enter to accept.
 * If Tab produces no suggestion, Ralph deactivates (nothing to do).
 * Script queue mode: sends explicit prompts in order.
 */

import { readFile } from "node:fs/promises";
import { RalphLoop } from "../ralph.js";
import { console as claudioConsole } from "../console.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let ralph: RalphLoop | null = null;
let ctx: PluginContext | null = null;
/** Direct write function bound to the session's PTY (not routed through active session) */
let directWrite: ((data: string) => void) | null = null;
/** Session ID that ralph is bound to */
let boundSessionId: string | null = null;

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

        _ctx.bus.set("ralph.queue", prompts);
        return ["--ralph", prompts[0], ...passThrough];
      },
    },
  },

  flags: [
    { name: "--ralph", type: "boolean", description: "Enable auto-continue for this session", default: false },
    { name: "--ralph-timeout", type: "number", description: "Idle timeout in seconds (default: 3)" },
    { name: "--ralph-max", type: "number", description: "Max iterations before stopping (default: 50)" },
    { name: "--ralph-msg", type: "string", description: "Custom continue message (default: Tab autosuggestion)" },
    { name: "--ralph-tab-timeout", type: "number", description: "Ms to wait for tab response (default: 500)" },
    { name: "--ralph-watch", type: "string", description: "Watch dir for file changes (default: cwd)" },
    { name: "--ralph-stale", type: "number", description: "Quit after N idle cycles with no changes (default: 3)" },
  ],

  keybindings: [
    {
      key: "\x12", // Ctrl+R
      label: "Ctrl+R",
      description: "Toggle auto-continue",
      handler() { ralphToggle(); },
    },
  ],

  async init(pluginCtx) {
    ctx = pluginCtx;
    const flags = pluginCtx.flags;
    const profileRalph = (pluginCtx.bus.get("profile.ralph") as Record<string, unknown>) ?? {};

    // Bus command protocol — controllable from terminal mode
    pluginCtx.bus.on("ralph.command", onBusCommand);

    let enabled = (flags["--ralph"] as boolean) || false;
    if (!enabled && profileRalph.enabled) enabled = true;

    if (!enabled) return;

    // Bind directly to the session's PTY so ralph runs headlessly
    // even when this session is backgrounded (not the active view)
    bindToSessionPty(pluginCtx);

    const queue = (pluginCtx.bus.get("ralph.queue") as string[] | undefined) ?? [];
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
      tabTimeout: (flags["--ralph-tab-timeout"] as number) ?? (profileRalph.tabTimeout as number),
      watchDir: (flags["--ralph-watch"] as string) ?? (profileRalph.watchDir as string),
      staleLimit: (flags["--ralph-stale"] as number) ?? (profileRalph.staleLimit as number),
    }, (data: string) => writeToPty(data));

    wireCallbacks(ralph);
    pushStatus();
  },

  async destroy() {
    if (ctx) {
      ctx.bus.off("ralph.command", onBusCommand);
    }
    if (ralph?.active) ralph.deactivate();
    ralph = null;
    ctx = null;
    directWrite = null;
    boundSessionId = null;
  },

  onStdin(data) {
    if (ralph?.active) {
      // Only deactivate if user is typing into ralph's session
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const manager = ctx?.bus.get("sessions.manager") as any;
      if (!manager || manager.activeId === boundSessionId) {
        ralph.deactivate();
      }
    }
    return data;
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

// ── Bus command protocol (controllable from terminal mode) ───────────

function onBusCommand(data: unknown): void {
  const cmd = data as string;
  switch (cmd) {
    case "on": ralphOn(); break;
    case "off": ralphOff(); break;
    case "toggle": ralphToggle(); break;
  }
}

/**
 * Bind ralph's I/O directly to the current session's PTY.
 * This lets ralph run headlessly even when the session is backgrounded.
 */
function bindToSessionPty(pluginCtx: PluginContext): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const manager = pluginCtx.bus.get("sessions.manager") as any;
  if (manager?.active) {
    const session = manager.active;
    boundSessionId = session.id;
    directWrite = (data: string) => session.pty.write(data);
    // Listen directly on PTY — fires even when session is backgrounded
    session.pty.on("data", (data: string) => {
      if (!ralph) return;
      ralph.onOutput(data);
      pushStatus();
    });
  } else {
    // Fallback for single-session / no manager (shouldn't happen)
    directWrite = (data: string) => pluginCtx.write(data);
  }
}

/** Write to ralph's bound PTY (direct, not routed through active session) */
function writeToPty(data: string): void {
  if (directWrite) directWrite(data);
  else ctx?.write(data);
}

function ralphOn(): void {
  if (!ctx) return;
  if (ralph?.active) return; // already on
  if (!ralph) {
    bindToSessionPty(ctx);
    ralph = new RalphLoop({}, (data: string) => writeToPty(data));
    wireCallbacks(ralph);
    ralph.onOutput();
  } else {
    ralph.activate();
  }
  pushStatus();
  claudioConsole.info("ralph ON");
}

function ralphOff(): void {
  if (!ralph?.active) return;
  ralph.deactivate();
  pushStatus();
  claudioConsole.info("ralph OFF");
}

function ralphToggle(): void {
  if (!ctx) return;
  if (ralph) {
    ralph.toggle();
    pushStatus();
    claudioConsole.info(ralph.active ? "ralph ON" : "ralph OFF");
  } else {
    ralphOn();
  }
}

function wireCallbacks(r: RalphLoop): void {
  r.onStatus(() => pushStatus());
  r.onMaxIterationsReached(() => {
    claudioConsole.warn("ralph: max iterations reached");
  });
  r.onTabEmptyExit(() => {
    claudioConsole.info("ralph: no suggestion, exiting");
  });
}

function pushStatus(): void {
  if (!ctx) return;
  const profileRalph = (ctx.bus.get("profile.ralph") as Record<string, unknown>) ?? {};
  const maxIterations = (ctx.flags["--ralph-max"] as number) ??
    (profileRalph.maxIterations as number) ?? 50;

  ctx.bus.set("status.ralph", {
    active: ralph?.active ?? false,
    iteration: ralph?.iteration ?? 0,
    maxIterations,
  });
  ctx.bus.emit("status");
}

export default plugin;
