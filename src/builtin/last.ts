/**
 * Last plugin — resume the most recent conversation.
 *
 * Uses the persistent session map from auto-rename to find the most recent
 * Claudio conversation and resume it directly by ID (no picker).
 *
 * Falls back to Claude's native picker + auto-select if the session map
 * doesn't have a resume ID yet (first resume after a fresh session).
 *
 * Subcommands:
 *   claudio last          — resume the most recent conversation
 *   claudio last <name>   — resume a conversation by its mapped name
 */

import { console as claudioConsole } from "../console.js";
import { stripAnsi } from "../ansi.js";
import { getMostRecent, getResumeId } from "./auto-rename.js";
import type { ClaudioPlugin } from "../plugin-api.js";

let waiting = false;
let write: ((data: string) => void) | null = null;
let buf = "";

const plugin: ClaudioPlugin = {
  name: "last",
  description: "Resume",

  // After auto-rename so session map is loaded
  order: { after: ["auto-rename"] },

  subcommands: {
    last: {
      description: "Resume the most recent conversation (or a named one)",
      usage: `  claudio last [name]              Resume a conversation (most recent or by name)`,
      async handler(args, pluginCtx) {
        const name = args[0];

        if (name) {
          // Specific conversation by name: claudio last claudio-dev
          const resumeId = getResumeId(name);
          if (resumeId) {
            claudioConsole.info(`Resuming "${name}" (${resumeId.slice(0, 8)}...)`);
            return ["--resume", resumeId];
          }
          claudioConsole.warn(`No resume ID found for "${name}" — falling back to picker`);
          pluginCtx.bus.set("last.autoSelect", true);
          return ["--resume"];
        }

        // No name: most recent conversation
        const recent = getMostRecent();
        if (recent?.entry.resumeId) {
          claudioConsole.info(`Resuming "${recent.name}" (${recent.entry.resumeId.slice(0, 8)}...)`);
          return ["--resume", recent.entry.resumeId];
        }

        // No resume ID yet — fall back to picker with auto-select
        if (recent) {
          claudioConsole.info(`No resume ID for "${recent.name}" yet — using picker`);
        }
        pluginCtx.bus.set("last.autoSelect", true);
        return ["--resume"];
      },
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.bus.get("last.autoSelect")) {
      waiting = true;
      write = pluginCtx.write;
      buf = "";
    }
  },

  onStdout(data) {
    if (!waiting || !write) return;
    // Accumulate cleaned output to handle text split across chunks
    buf += stripAnsi(data);
    // Keep buffer bounded (last 2KB)
    if (buf.length > 2048) buf = buf.slice(-1024);
    if (buf.includes("Resume") || buf.includes("cancel")) {
      waiting = false;
      const w = write;
      write = null;
      buf = "";
      claudioConsole.debug("Resume picker detected, auto-selecting");
      setTimeout(() => w("\r"), 150);
    }
  },

  async destroy() {
    waiting = false;
    write = null;
    buf = "";
  },
};

export default plugin;
