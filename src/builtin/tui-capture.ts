/**
 * TUI Capture plugin — records raw PTY bytes for ANSI sequence discovery.
 *
 * Activated by --tui-capture flag. Writes raw output chunks to JSONL in
 * ~/.claudio/captures/ with hex, printable, and bus state snapshots.
 *
 * Usage:
 *   claudio --tui-capture
 *   claudio --tui-capture --tui-capture-dir ./my-captures
 *
 * Analyze captures:
 *   node scripts/analyze-captures.mjs ~/.claudio/captures/
 */

import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let captureDir = "";
let captureFile = "";
let ctx: PluginContext | null = null;
let chunkIndex = 0;

/** Convert a string to hex representation */
function toHex(s: string): string {
  return Array.from(Buffer.from(s))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(" ");
}

/** Strip control chars for readable printable preview */
function toPrintable(s: string): string {
  return s
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "<CSI>")
    .replace(/\x1b\][^\x07]*\x07/g, "<OSC>")
    .replace(/\x1b[()][A-Z0-9]/g, "<CS>")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (c) => `<${c.charCodeAt(0).toString(16)}>`)
    .replace(/\r/g, "<CR>")
    .replace(/\n/g, "<LF>");
}

function getBusSnapshot(): Record<string, unknown> {
  if (!ctx) return {};
  const snap: Record<string, unknown> = {};
  for (const [k, v] of ctx.bus.getByPrefix("session.")) {
    if (k === "sessions.manager") continue;
    snap[k] = v;
  }
  return snap;
}

const plugin: ClaudioPlugin = {
  name: "tui-capture",
  description: "Raw PTY capture for TUI sequence discovery",
  order: { priority: -90 }, // Run very early — capture before other plugins process

  flags: [
    { name: "--tui-capture", type: "boolean", description: "Enable raw PTY capture to JSONL", default: false },
    { name: "--tui-capture-dir", type: "string", description: "Capture output directory" },
  ],

  async init(pluginCtx) {
    if (!pluginCtx.flags["--tui-capture"]) return;

    ctx = pluginCtx;
    captureDir = (pluginCtx.flags["--tui-capture-dir"] as string) ||
      path.join(homedir(), ".claudio", "captures");

    mkdirSync(captureDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    captureFile = path.join(captureDir, `capture-${timestamp}.jsonl`);
    chunkIndex = 0;

    // Write header
    writeFileSync(captureFile, JSON.stringify({
      type: "header",
      ts: Date.now(),
      startedAt: new Date().toISOString(),
      pid: pluginCtx.pid,
      profile: pluginCtx.profile,
    }) + "\n");

    const { console: cc } = await import("../console.js");
    cc.info(`TUI capture: ${captureFile}`);
  },

  onStdout(data) {
    if (!captureFile || !ctx) return;

    const entry = {
      type: "chunk",
      i: chunkIndex++,
      ts: Date.now(),
      len: data.length,
      hex: toHex(data),
      printable: toPrintable(data),
      busState: getBusSnapshot(),
    };

    appendFileSync(captureFile, JSON.stringify(entry) + "\n");
  },

  onStdin(data) {
    if (!captureFile || !ctx) return data;

    const entry = {
      type: "input",
      i: chunkIndex++,
      ts: Date.now(),
      len: data.length,
      hex: toHex(data),
      printable: toPrintable(data),
    };

    appendFileSync(captureFile, JSON.stringify(entry) + "\n");
    return data; // Pass through — capture only
  },

  async destroy() {
    if (captureFile && ctx) {
      appendFileSync(captureFile, JSON.stringify({
        type: "footer",
        ts: Date.now(),
        totalChunks: chunkIndex,
      }) + "\n");
    }
    ctx = null;
    captureFile = "";
    chunkIndex = 0;
  },
};

export default plugin;
