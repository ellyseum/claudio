/**
 * Daemon lifecycle management — start/stop/status/restart/logs.
 *
 * `claudio daemon start` forks a detached Claudio process with
 * --claudio-no-session, writes daemon.pid, polls for web-state.json,
 * then prints the URL and exits. The daemon runs headless, serving
 * the web UI. Sessions are created via browser or API.
 */

import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync, openSync, closeSync, watch, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "cli.js");

const CLAUDIO_DIR = join(homedir(), ".claudio");
const DAEMON_PID_FILE = join(CLAUDIO_DIR, "daemon.pid");
const DAEMON_LOG_FILE = join(CLAUDIO_DIR, "daemon.log");
const WEB_STATE_FILE = join(CLAUDIO_DIR, "web-state.json");

/** Read daemon.pid and verify PID is alive. Returns PID or null. */
function readAlivePid(): number | null {
  try {
    const raw = readFileSync(DAEMON_PID_FILE, "utf-8").trim();
    const pid = parseInt(raw, 10);
    if (isNaN(pid)) return null;
    process.kill(pid, 0); // throws if dead
    return pid;
  } catch {
    return null;
  }
}

/** Read web-state.json if it exists and its PID is alive. */
function readWebState(): { url: string; token: string; pid: number; startedAt?: string; sessions?: unknown[] } | null {
  try {
    const raw = readFileSync(WEB_STATE_FILE, "utf-8");
    const state = JSON.parse(raw);
    if (typeof state.url !== "string" || typeof state.pid !== "number") return null;
    process.kill(state.pid, 0); // throws if dead
    return state;
  } catch {
    return null;
  }
}

/** Check if any Claudio instance is already running (daemon or foreground). */
function findRunning(): { pid: number; source: "daemon" | "foreground"; url?: string; token?: string; startedAt?: string } | null {
  const daemonPid = readAlivePid();
  const webState = readWebState();

  if (daemonPid) {
    return {
      pid: daemonPid,
      source: "daemon",
      url: webState?.url,
      token: webState?.token,
      startedAt: webState?.startedAt,
    };
  }

  if (webState) {
    return {
      pid: webState.pid,
      source: "foreground",
      url: webState.url,
      token: webState.token,
      startedAt: webState.startedAt,
    };
  }

  return null;
}

/** Wait for a condition to become true, polling at intervalMs. */
function pollUntil(check: () => boolean, timeoutMs: number, intervalMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (check()) return resolve(true);
      if (Date.now() - start > timeoutMs) return resolve(false);
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

// ── Commands ────────────────────────────────────────────────────────

async function start(args: string[]): Promise<void> {
  const existing = findRunning();
  if (existing) {
    process.stderr.write(`Claudio already running (PID ${existing.pid}, ${existing.source}).\n`);
    if (existing.url) process.stderr.write(`  URL: ${existing.url}\n`);
    process.exit(1);
  }

  // Build forwarded args: everything passed after `daemon start`, plus --claudio-no-session
  const forwardedArgs = [...args];
  if (!forwardedArgs.includes("--claudio-no-session") && !forwardedArgs.includes("--no-session")) {
    forwardedArgs.push("--claudio-no-session");
  }

  // Open log file for append
  const logFd = openSync(DAEMON_LOG_FILE, "a");

  const child = spawn(process.execPath, [CLI_PATH, ...forwardedArgs], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...process.env, CLAUDIO_DAEMON: "1" },
  });

  const childPid = child.pid;
  if (!childPid) {
    process.stderr.write("Failed to fork daemon process.\n");
    closeSync(logFd);
    process.exit(1);
  }

  child.unref();
  closeSync(logFd);

  // Write PID file
  writeFileSync(DAEMON_PID_FILE, String(childPid), "utf-8");

  // Poll for web-state.json to appear with matching PID (up to 10s)
  process.stderr.write(`Daemon starting (PID ${childPid})...\n`);
  const ready = await pollUntil(() => {
    const state = readWebState();
    return state !== null && state.pid === childPid;
  }, 10000, 100);

  if (ready) {
    const state = readWebState()!;
    process.stderr.write(`Daemon ready.\n`);
    process.stderr.write(`  URL:   ${state.url}\n`);
    process.stderr.write(`  Token: ${state.token}\n`);
    process.stderr.write(`  PID:   ${childPid}\n`);
    process.stderr.write(`  Log:   ${DAEMON_LOG_FILE}\n`);
  } else {
    process.stderr.write(`Daemon forked (PID ${childPid}) but web server didn't start within 10s.\n`);
    process.stderr.write(`Check logs: claudio daemon logs\n`);
  }
}

async function stop(): Promise<void> {
  const existing = findRunning();
  if (!existing) {
    process.stderr.write("Claudio is not running.\n");
    return;
  }

  const { pid, source } = existing;
  process.stderr.write(`Stopping Claudio (PID ${pid}, ${source})...\n`);
  process.kill(pid, "SIGTERM");

  // Poll for death (up to 10s)
  const dead = await pollUntil(() => {
    try { process.kill(pid, 0); return false; } catch { return true; }
  }, 10000, 200);

  if (!dead) {
    process.stderr.write("Didn't stop gracefully, sending SIGKILL...\n");
    try { process.kill(pid, "SIGKILL"); } catch { /* already dead */ }
  }

  // Clean up state files
  try { unlinkSync(DAEMON_PID_FILE); } catch { /* already gone */ }
  try { unlinkSync(WEB_STATE_FILE); } catch { /* already gone */ }
  process.stderr.write("Claudio stopped.\n");
}

function status(): void {
  const existing = findRunning();
  if (!existing) {
    process.stderr.write("Daemon is not running.\n");
    return;
  }

  process.stderr.write(`Claudio daemon: running (${existing.source})\n`);
  process.stderr.write(`  PID:  ${existing.pid}\n`);
  if (existing.url) process.stderr.write(`  URL:  ${existing.url}\n`);

  if (existing.startedAt) {
    const elapsed = Date.now() - new Date(existing.startedAt).getTime();
    const hours = Math.floor(elapsed / 3600000);
    const mins = Math.floor((elapsed % 3600000) / 60000);
    process.stderr.write(`  Up:   ${hours}h ${mins}m\n`);
  }

  // Show session count from web-state
  const webState = readWebState();
  if (webState?.sessions && Array.isArray(webState.sessions)) {
    process.stderr.write(`  Sessions: ${webState.sessions.length}\n`);
  }
}

async function restart(args: string[]): Promise<void> {
  const existing = findRunning();
  if (existing) {
    await stop();
    // Brief pause for port release
    await new Promise(r => setTimeout(r, 500));
  }
  await start(args);
}

function logs(args: string[]): void {
  const follow = args.includes("-f") || args.includes("--follow");

  let content: string;
  try {
    content = readFileSync(DAEMON_LOG_FILE, "utf-8");
  } catch {
    process.stderr.write(`No log file at ${DAEMON_LOG_FILE}\n`);
    return;
  }

  if (!follow) {
    // Print last 100 lines
    const lines = content.split("\n");
    const tail = lines.slice(-100);
    process.stdout.write(tail.join("\n"));
    if (!content.endsWith("\n")) process.stdout.write("\n");
    return;
  }

  // Follow mode: print existing content, then watch for changes
  process.stdout.write(content);
  let position = Buffer.byteLength(content, "utf-8");

  const watcher = watch(DAEMON_LOG_FILE, () => {
    try {
      const stat = statSync(DAEMON_LOG_FILE);
      if (stat.size > position) {
        const fd = openSync(DAEMON_LOG_FILE, "r");
        const buf = Buffer.alloc(stat.size - position);
        const { readSync } = require("node:fs") as typeof import("node:fs");
        readSync(fd, buf, 0, buf.length, position);
        closeSync(fd);
        process.stdout.write(buf.toString("utf-8"));
        position = stat.size;
      }
    } catch { /* file may have been truncated */ }
  });

  // Keep alive until Ctrl+C
  process.on("SIGINT", () => {
    watcher.close();
    process.exit(0);
  });
}

// ── Dispatcher ──────────────────────────────────────────────────────

export async function handleDaemonCommand(verb: string, args: string[]): Promise<void> {
  switch (verb) {
    case "start":   return start(args);
    case "stop":    return stop();
    case "status":  return status();
    case "restart": return restart(args);
    case "logs":    return logs(args);
    default:
      process.stderr.write(`Unknown daemon command: ${verb}\n`);
      process.stderr.write("Usage: claudio daemon [start|stop|status|restart|logs]\n");
      process.exit(1);
  }
}
