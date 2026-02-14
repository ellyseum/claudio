/**
 * Status plugin — renders a compact status badge in the top-right corner.
 *
 * Uses ANSI cursor save/restore — no tmux panes, no files, works everywhere.
 * Reads ALL status from the bus generically via getByPrefix("status.").
 */

import { writeStatusOverlay, type StatusInfo } from "../tmux.js";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let ctx: PluginContext | null = null;

function render(): void {
  if (!ctx) return;

  const entries = ctx.bus.getByPrefix("status.");
  const ralphStatus = entries.get("status.ralph") as {
    active?: boolean; iteration?: number; maxIterations?: number;
  } | undefined;

  const resumeId = ctx.bus.get("session.resumeId") as string | undefined;
  const sessionCompact = entries.get("status.session") as string | undefined;

  const info: StatusInfo = {
    ralphActive: ralphStatus?.active ?? false,
    iteration: ralphStatus?.iteration ?? 0,
    maxIterations: ralphStatus?.maxIterations ?? 50,
    profile: ctx.profile,
    resumeId,
    session: sessionCompact,
  };

  writeStatusOverlay(info);
}

const plugin: ClaudioPlugin = {
  name: "tmux-status",
  description: "Status Overlay",

  order: { priority: 100 },

  flags: [
    {
      name: "--claudio-no-status",
      type: "boolean",
      description: "Disable the status overlay",
      default: false,
    },
  ],

  async init(pluginCtx) {
    ctx = pluginCtx;
    if (pluginCtx.flags["--claudio-no-status"]) return;

    pluginCtx.bus.on("status", render);
  },

  async destroy() {
    if (ctx) ctx.bus.off("status", render);
    ctx = null;
  },
};

export default plugin;
