/**
 * Last plugin — resume the most recent conversation.
 *
 * `claudio last` rewrites to `--resume` (no args) which triggers Claude's
 * native conversation picker. Once the picker renders (detected by
 * "Resume" or "cancel" in accumulated output), sends Enter to
 * auto-select the top (most recent) conversation.
 */

import { console as claudioConsole } from "../console.js";
import type { ClaudioPlugin } from "../plugin-api.js";

// Strip ANSI escapes (CSI, OSC, simple escapes) + control chars
const stripAnsi = (s: string) =>
  s.replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")  // OSC sequences
   .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")          // CSI sequences
   .replace(/\x1b[()][A-Z0-9]/g, "")                 // charset sequences
   .replace(/\x1b[=>]/g, "")                          // keypad mode
   .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");   // control chars (keep \n \r \t)

let waiting = false;
let write: ((data: string) => void) | null = null;
let buf = "";

const plugin: ClaudioPlugin = {
  name: "last",
  description: "Resume",

  subcommands: {
    last: {
      description: "Resume the most recent conversation",
      usage: `  claudio last                   Resume the most recent conversation`,
      async handler(_args, pluginCtx) {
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
