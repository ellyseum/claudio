#!/usr/bin/env node

/**
 * Claudio Shell — thin process supervisor.
 *
 * Spawns core.js (the engine) with inherited stdio. When the engine exits
 * with code 100 (Layer C hot reload), respawns it automatically. The terminal
 * never drops because this process owns it and never exits during reloads.
 *
 * This file should NEVER need changes. All logic lives in core.ts.
 */

import { spawn } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CORE_PATH = join(__dirname, "core.js");
const SNAPSHOT_PATH = join(homedir(), ".claudio", "hot-reload-snapshot.json");

/** Exit code that core uses to signal "restart me" (Layer C hot reload). */
const RELOAD_EXIT_CODE = 100;

// ── Daemon subcommand (intercept before spawnCore) ───────────────
async function main() {
  if (process.argv[2] === "daemon") {
    const { handleDaemonCommand } = await import("./daemon.js");
    await handleDaemonCommand(process.argv[3] ?? "status", process.argv.slice(4));
    return;
  }
  spawnCore();
}

main().catch(err => {
  process.stderr.write(`claudio: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

function spawnCore(): void {
  const env = { ...process.env };

  // If a hot-reload snapshot exists, tell core to restore from it
  if (existsSync(SNAPSHOT_PATH)) {
    env.CLAUDIO_HOT_RELOAD = SNAPSHOT_PATH;
  }

  const child = spawn(process.execPath, [CORE_PATH, ...process.argv.slice(2)], {
    stdio: "inherit",
    env,
  });

  // Forward signals to core
  const forwardSignal = (signal: NodeJS.Signals) => {
    try { child.kill(signal); } catch { /* already dead */ }
  };
  process.on("SIGINT", () => forwardSignal("SIGINT"));
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGHUP", () => forwardSignal("SIGHUP"));

  child.on("exit", (code, signal) => {
    // Clean up signal handlers (they reference this specific child)
    process.removeAllListeners("SIGINT");
    process.removeAllListeners("SIGTERM");
    process.removeAllListeners("SIGHUP");

    if (code === RELOAD_EXIT_CODE) {
      // Layer C: engine requested restart
      process.stderr.write("\x1b[2m[claudio] Reloading engine...\x1b[0m\n");
      setTimeout(spawnCore, 150);
      return;
    }

    // Normal exit or crash — propagate
    const exitCode = code ?? (signal ? 1 : 0);
    process.exit(exitCode);
  });
}

// spawnCore() — now called from main()
