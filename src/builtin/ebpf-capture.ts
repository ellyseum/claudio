/**
 * eBPF Capture plugin — kernel-level SSL/TLS traffic capture for Claude sessions.
 *
 * Spawns carapace's ssl-monitor.js with --target-pid pointing at Claude's
 * process tree + --output-jsonl for structured output. Reads stdout line-by-line,
 * parses JSON events, emits them on bus for Nectar (Track 3) to record.
 *
 * Requirements:
 *   - Linux 5.8+ kernel
 *   - CAP_BPF capability (or root)
 *   - carapace/ebpf/ directory with ssl-monitor.js + compiled BPF programs
 *
 * Activated by --ebpf flag.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";

let monitor: ChildProcess | null = null;
let ctx: PluginContext | null = null;
let targetPid: number | null = null;

/** Check if current process has CAP_BPF capability */
function hasCapBpf(): boolean {
  try {
    const status = readFileSync("/proc/self/status", "utf-8");
    const match = status.match(/CapBnd:\s*([0-9a-f]+)/i);
    if (!match) return false;
    const caps = BigInt("0x" + match[1]);
    const CAP_BPF = BigInt(1) << BigInt(39);
    return (caps & CAP_BPF) !== BigInt(0);
  } catch {
    return false;
  }
}

/** Check if running as root */
function isRoot(): boolean {
  return process.getuid?.() === 0;
}

/** Find the ssl-monitor.js script */
function findMonitor(): string | null {
  // Check relative to honeybee project (most likely location)
  const candidates = [
    join(process.cwd(), "carapace", "ebpf", "ssl-monitor.js"),
    resolve(join(import.meta.url.replace("file://", ""), "..", "..", "..", "..", "honeybee", "carapace", "ebpf", "ssl-monitor.js")),
    join(homedir(), "projects", "honeybee", "carapace", "ebpf", "ssl-monitor.js"),
  ];

  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

/** Refresh PID tree — find all descendants of rootPid */
function refreshPidTree(rootPid: number): Set<number> {
  const pids = new Set<number>([rootPid]);
  try {
    const { readdirSync } = require("node:fs");
    const entries = readdirSync("/proc").filter((e: string) => /^\d+$/.test(e));
    for (const pidStr of entries) {
      try {
        const stat = readFileSync(`/proc/${pidStr}/stat`, "utf-8");
        // Format: pid (comm) state ppid ...
        const match = stat.match(/^\d+ \([^)]+\) \S+ (\d+)/);
        if (match) {
          const ppid = parseInt(match[1], 10);
          if (pids.has(ppid)) {
            pids.add(parseInt(pidStr, 10));
          }
        }
      } catch {
        // Process may have exited
      }
    }
  } catch {
    // /proc not available
  }
  return pids;
}

const plugin: ClaudioPlugin = {
  name: "ebpf-capture",
  description: "eBPF SSL/TLS Capture",

  // After session-parser — needs session PID
  order: { priority: -15, after: ["session-parser"] },

  flags: [
    { name: "--ebpf", type: "boolean", description: "Enable eBPF SSL/TLS capture", default: false },
    { name: "--ebpf-scan", type: "boolean", description: "Run carapace scanner on captured traffic", default: false },
  ],

  async init(pluginCtx) {
    if (!pluginCtx.flags["--ebpf"]) return;

    ctx = pluginCtx;

    // Check capabilities
    if (!isRoot() && !hasCapBpf()) {
      console.error("[ebpf] WARNING: Missing CAP_BPF capability. eBPF capture disabled.");
      console.error("[ebpf] Run with sudo or: sudo setcap cap_bpf+ep $(which node)");
      return;
    }

    // Find ssl-monitor.js
    const monitorPath = findMonitor();
    if (!monitorPath) {
      console.error("[ebpf] ssl-monitor.js not found. eBPF capture disabled.");
      return;
    }

    // Wait for session PID from bus
    const startMonitor = (pid: number) => {
      targetPid = pid;

      const args = ["--output-jsonl", "--target-pid", String(pid)];
      if (pluginCtx.flags["--ebpf-scan"]) {
        args.push("--scan");
      }

      monitor = spawn("node", [monitorPath, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      if (!monitor.stdout || !monitor.stderr) {
        console.error("[ebpf] Failed to start ssl-monitor");
        monitor = null;
        return;
      }

      // Read JSONL from stdout
      const rl = createInterface({ input: monitor.stdout });
      rl.on("line", (line) => {
        try {
          const event = JSON.parse(line);
          pluginCtx.bus.emit("ebpf.event", event);
        } catch {
          // Non-JSON output (e.g., startup messages)
        }
      });

      // Log stderr (non-critical)
      monitor.stderr.on("data", (data: Buffer) => {
        const msg = data.toString().trim();
        if (msg) console.error(`[ebpf] ${msg}`);
      });

      monitor.on("exit", (code) => {
        if (code !== null && code !== 0) {
          console.error(`[ebpf] ssl-monitor exited with code ${code}`);
        }
        monitor = null;
      });

      console.error(`[ebpf] Monitoring PID ${pid} (and children)`);
    };

    // Try to get PID immediately from bus
    const sessionPid = pluginCtx.bus.get("session.pid") as number | undefined;
    if (sessionPid) {
      startMonitor(sessionPid);
    } else {
      // Wait for session to start
      pluginCtx.bus.on("session", () => {
        const pid = pluginCtx.bus.get("session.pid") as number | undefined;
        if (pid && !monitor) {
          startMonitor(pid);
        }
      });
    }
  },

  async destroy() {
    if (monitor) {
      try {
        monitor.kill("SIGTERM");
        // Give it a second to flush
        await new Promise<void>((resolve) => {
          const timeout = setTimeout(() => {
            monitor?.kill("SIGKILL");
            resolve();
          }, 2000);
          monitor?.on("exit", () => {
            clearTimeout(timeout);
            resolve();
          });
        });
      } catch {
        // Already dead
      }
      monitor = null;
    }
    targetPid = null;
    ctx = null;
  },
};

export default plugin;
