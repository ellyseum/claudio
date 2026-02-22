/**
 * Hot Reload plugin — watches dist/ for changes and triggers graduated reloads.
 *
 * Layer A: dist/web/** → browser auto-refresh (broadcastEvent reload)
 * Layer B: dist/builtin/** (non-core) → kill + --resume all Claude sessions
 * Layer C: dist/cli.js, dist/session.js, dist/pty.js etc. → Claudio self-restart
 *
 * Gated by --dev flag. Does nothing without it.
 */

import { watch, readFileSync, readdirSync, statSync, appendFileSync, existsSync, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ── Debug file logger (survives Layer C restarts) ───────────
const HR_LOG = "/tmp/claudio-hot-reload.log";
import { log } from "../logger.js";
function hrLog(msg: string): void {
  const ts = new Date().toISOString();
  try { appendFileSync(HR_LOG, `[${ts}] ${msg}\n`); } catch { /* ignore */ }
  log("DEBUG", "hot-reload", msg);
}
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager } from "../session.js";
import { saveSnapshot, SNAPSHOT_PATH, type SaveExtras } from "../snapshot.js";
import { console as claudioConsole } from "../console.js";
import { showToast } from "../tmux.js";

// ── File categorization ─────────────────────────────────────

type ReloadLevel = "web" | "session" | "self";

/** Core files that require an engine restart (Layer C).
 *  cli.js is the shell — it never triggers a reload (never changes). */
const CORE_FILES = new Set([
  "core.js", "session.js", "pty.js", "bridge.js",
  "event-bus.js", "plugin-loader.js", "plugin-api.js",
  "snapshot.js", "index.js", "console.js", "config.js",
  "profiles.js", "identity.js", "plugins.js", "plugin-gen.js",
  "client.js",
]);

/**
 * Categorize a changed file path (relative to dist/) into its reload level.
 * Returns null for files we should ignore (.d.ts, .map).
 */
export function categorizeChange(relativePath: string): ReloadLevel | null {
  // Normalize separators
  const normalized = relativePath.replace(/\\/g, "/");

  // Skip type declarations and sourcemaps
  if (normalized.endsWith(".d.ts") || normalized.endsWith(".js.map")) return null;

  // Only care about .js files (and .html in web/)
  if (!normalized.endsWith(".js") && !normalized.endsWith(".html") && !normalized.endsWith(".css")) {
    return null;
  }

  // web/ prefix → Layer A
  if (normalized.startsWith("web/")) return "web";

  // Core files at dist/ root → Layer C
  const basename = path.basename(normalized);
  if (CORE_FILES.has(basename) && !normalized.includes("/")) return "self";

  // Everything else (builtins, hooks, ralph, ansi, mcp, recipes, clio, etc.) → Layer B
  return "session";
}

// ── Content hash cache (prevents false reloads from tsc re-writing identical files) ──

const hashCache = new Map<string, string>();
let distDir = "";

/** Compute SHA-256 of a file's contents. Returns null if file can't be read. */
function hashFile(absPath: string): string | null {
  try {
    const buf = readFileSync(absPath);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

/** Seed the hash cache with current dist/ contents on startup. */
function seedHashCache(dir: string): void {
  function walk(d: string, prefix: string): void {
    let entries: string[];
    try { entries = readdirSync(d); } catch { return; }
    for (const name of entries) {
      const full = path.join(d, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) { walk(full, rel); continue; }
      if (!name.endsWith(".js") && !name.endsWith(".html") && !name.endsWith(".css")) continue;
      if (name.endsWith(".d.ts") || name.endsWith(".js.map")) continue;
      const h = hashFile(full);
      if (h) hashCache.set(rel, h);
    }
  }
  walk(dir, "");
}

/**
 * Check if a file actually changed content. Returns true if the file
 * content differs from the cached hash (or if it's new/unreadable).
 * Updates the cache on change.
 */
function contentChanged(relativePath: string): boolean {
  const absPath = path.join(distDir, relativePath);
  const newHash = hashFile(absPath);

  if (newHash === null) {
    // File was deleted or unreadable — treat as changed
    hashCache.delete(relativePath);
    return true;
  }

  const oldHash = hashCache.get(relativePath);
  hashCache.set(relativePath, newHash);

  // New file or different content
  return oldHash !== newHash;
}

// ── Plugin state ────────────────────────────────────────────

let watcher: FSWatcher | null = null;
let ctx: PluginContext | null = null;
let devMode = false;
let webOnly = false;
let noSelf = false;
let reloading = false;

/** Pending auto-continue cancel callbacks, keyed by session ID. */
const pendingAutoContinues = new Map<string, () => void>();

// Debounce state
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let pendingLevel: ReloadLevel | null = null;
/** Files that actually changed during the debounce window */
const pendingChangedFiles = new Set<string>();

// For snapshot extras
let pluginProfile = "user";
let pluginIdentity: string | undefined;
let pluginDebug = false;

// ── Layer handlers ──────────────────────────────────────────

function triggerWebRefresh(): void {
  if (!ctx) return;
  claudioConsole.info("[hot-reload] Layer A: refreshing web clients");
  showToast({ message: "\x1b[33m↻ Web refresh\x1b[0m", durationMs: 2000 });
  ctx.bus.emit("hot-reload.web");
}

async function triggerSessionReload(): Promise<void> {
  if (!ctx) return;

  // Signal other plugins (voice, etc.) to stop writing to PTYs
  ctx.bus.set("hot-reload.active", true);

  // No web refresh here — Layer B only restarts sessions.
  // Web clients detect the WS drop and auto-reconnect on their own.

  const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;
  if (!manager) {
    ctx.bus.set("hot-reload.active", false);
    claudioConsole.warn("[hot-reload] Layer B: no session manager available");
    return;
  }

  claudioConsole.info("[hot-reload] Layer B: restarting all sessions with --resume");
  showToast({ message: "\x1b[33m↻ Hot reload: reconnecting sessions…\x1b[0m", durationMs: 8000 });
  hrLog("Layer B: triggerSessionReload() called");

  const sessionList = manager.list().filter(s => !s.exited);

  // Snapshot which sessions are currently active (have spinners/tool execution)
  // BEFORE we kill them. Only active sessions get auto-continued.
  const wasActive = new Set<string>();
  for (const info of sessionList) {
    const isActive = info.id === manager.activeId;
    const activity = isActive
      ? ctx.bus.get("session.activity")
      : (ctx.bus.get(`sessions.${info.id}.state`) as Record<string, unknown> | undefined)?.activity;
    if (activity != null) wasActive.add(info.id);
  }
  hrLog(`Layer B: ${sessionList.length} sessions, ${wasActive.size} active: ${[...wasActive].join(", ")}`);

  // Sequential — one at a time to avoid races
  for (const info of sessionList) {
    const session = manager.sessions.get(info.id);
    if (!session) continue;

    const isActive = info.id === manager.activeId;

    // Resume ID: read the ONE .jsonl in the session's sandbox.
    // Per-session sandbox isolation means there's exactly 0 or 1 JSONL file.
    // No bus fallback, no session-map guessing — deterministic.
    let resumeId: string | undefined;
    const configDir = session.env.CLAUDE_CONFIG_DIR;
    if (configDir) {
      const slug = session.cwd.replace(/\//g, "-");
      const projDir = path.join(configDir, "projects", slug);
      try {
        const jsonls = readdirSync(projDir)
          .filter(f => f.endsWith(".jsonl") && !f.startsWith("."));
        if (jsonls.length === 1) {
          resumeId = jsonls[0].replace(/\.jsonl$/, "");
        }
        hrLog(`Layer B: "${info.id}" sandbox JSONL discovery: ${jsonls.length} files, resumeId=${resumeId?.slice(0, 8) ?? "null"}`);
      } catch {
        hrLog(`Layer B: "${info.id}" sandbox projDir not found: ${projDir}`);
      }
    } else {
      hrLog(`Layer B: "${info.id}" no CLAUDE_CONFIG_DIR — starting fresh`);
    }

    try {
      // Kill
      hrLog(`Layer B: killing "${info.id}"`);
      manager.kill(info.id);

      // Wait for exit (10s timeout)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          hrLog(`Layer B: TIMEOUT waiting for "${info.id}" to exit`);
          claudioConsole.warn(`[hot-reload] Timeout waiting for "${info.id}" to exit`);
          manager.off("session-exit", onExit);
          resolve();
        }, 10000);

        const onExit = ({ id }: { id: string }) => {
          if (id === info.id) {
            clearTimeout(timer);
            manager.off("session-exit", onExit);
            resolve();
          }
        };

        // Check if already exited
        const s = manager.sessions.get(info.id);
        if (s?.exitCode !== undefined) { clearTimeout(timer); resolve(); return; }
        manager.on("session-exit", onExit);
      });

      // Remove so we can reuse the ID
      manager.remove(info.id);

      // Clear stale bus state from old session — new parser starts fresh
      // but won't publish until it sees parseable glyphs. Set to undefined
      // so isIdle() knows "parser not ready" vs "parser says idle" (null/false).
      if (isActive) {
        ctx.bus.set("session.activity", undefined);
        ctx.bus.set("session.blocking", undefined);
        ctx.bus.set("session.blockingType", undefined);
      }
      ctx.bus.set(`sessions.${info.id}.state`, undefined);

      // Reset terminal before respawn — clears garbled state from old session
      if (isActive) {
        process.stdout.write("\x1bc"); // full terminal reset
        // Show loading indicator immediately — without this, the user sees a
        // blank screen for 3-8s while Claude loads with --resume and thinks
        // the reload broke. Yellow spinner + message until Claude's own UI takes over.
        process.stdout.write("\x1b[33m\u23f3 Resuming session");
        if (resumeId) process.stdout.write(` (${resumeId.slice(0, 8)}...)`);
        process.stdout.write("\x1b[0m\n");
      }

      // Respawn: --resume <id> if known, --continue for active session, fresh for others.
      // Using --continue for multiple sessions in the same CWD causes collision.
      let sessionArgs: string[];
      if (resumeId) {
        sessionArgs = ["--resume", resumeId];
      } else if (isActive) {
        sessionArgs = ["--continue"]; // active: most recent in CWD
        claudioConsole.info(`[hot-reload] Restoring "${info.id}" with --continue (active, no saved resume ID)`);
      } else {
        sessionArgs = []; // non-active: start fresh (was fresh anyway)
        claudioConsole.info(`[hot-reload] Restoring "${info.id}" fresh (non-active, no saved resume ID)`);
      }
      // Force-clear terminal mode gates. If the terminal plugin activated during
      // the kill→create gap (race with all-exited → terminal.enter), these gates
      // would suppress all PTY output from the new session.
      if (isActive && ctx) {
        ctx.bus.set("io.muted", false);
        ctx.bus.set("io.captured", false);
      }

      hrLog(`Layer B: creating session "${info.id}" with args: ${JSON.stringify(sessionArgs)}`);
      const newSession = await manager.create(info.id, {
        activate: isActive,
        claudeArgs: sessionArgs,
      });
      hrLog(`Layer B: session "${info.id}" created, pty pid=${(newSession as unknown as { pty: { pid?: number } }).pty?.pid ?? "?"}`);

      // Force resize to trigger Claude's UI repaint
      if (isActive && process.stdout.columns && process.stdout.rows) {
        newSession.pty.resize(process.stdout.columns, process.stdout.rows);
        hrLog(`Layer B: resized "${info.id}" to ${process.stdout.columns}x${process.stdout.rows}`);
      }

      claudioConsole.info(`[hot-reload] Session "${info.id}" restarted`);
      if (isActive) {
        showToast({ message: "\x1b[32m✓ Reconnected\x1b[0m", durationMs: 3000 });
      }

      // Auto-continue only sessions that were actively working before reload
      if (wasActive.has(info.id) && ctx) {
        hrLog(`Layer B: session "${info.id}" was active — scheduling auto-continue`);
        scheduleAutoContinue(info.id, newSession, isActive, ctx);
      } else {
        hrLog(`Layer B: session "${info.id}" was NOT active — no auto-continue (wasActive=${[...wasActive].join(",")})`);
      }
    } catch (err: unknown) {
      claudioConsole.error(`[hot-reload] Failed to restart "${info.id}": ${err instanceof Error ? err.message : "unknown"}`);
    }
  }

  // Clear the guard so plugins can write to PTYs again
  if (ctx) ctx.bus.set("hot-reload.active", false);
}

/**
 * After a hot-reload respawn, wait for the session to reach idle state
 * then send a continuation prompt. Only fires if Claude was actively working
 * before the reload — idle sessions just reconnect silently.
 */
function scheduleAutoContinue(
  sessionId: string,
  session: { pty: { write: (data: string) => void } },
  isActive: boolean,
  pluginCtx: PluginContext,
): void {
  const PROMPT = "Continue from where you left off.";
  const SETTLE_MS = 1000;  // wait 1s of stable idle before sending
  const MAX_WAIT_MS = 30000; // give up after 30s
  const STARTUP_DELAY_MS = 5000; // wait 5s for --resume to load before checking idle

  hrLog(`scheduleAutoContinue("${sessionId}", isActive=${isActive})`);

  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let fired = false;

  // Register for user-input cancellation
  pendingAutoContinues.set(sessionId, () => {
    if (fired) return;
    fired = true; // prevent fire() from running
    hrLog(`CANCELLED auto-continue for "${sessionId}" — user input detected`);
    claudioConsole.info(`[hot-reload] Auto-continue cancelled for "${sessionId}" — user is typing`);
    cleanup();
  });

  const cleanup = () => {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    if (maxTimer) { clearTimeout(maxTimer); maxTimer = null; }
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    pluginCtx.bus.off("session", onSessionEvent);
    pendingAutoContinues.delete(sessionId);
  };

  const fire = () => {
    if (fired) return;
    fired = true;
    cleanup();
    // Snapshot bus state at fire time for debugging
    const busActivity = pluginCtx.bus.get("session.activity");
    const busBlocking = pluginCtx.bus.get("session.blocking");
    const busMode = pluginCtx.bus.get("session.mode");
    const busResumeId = pluginCtx.bus.get("session.resumeId");
    hrLog(`FIRING auto-continue for "${sessionId}" — bus: activity=${JSON.stringify(busActivity)}, blocking=${busBlocking}, mode=${busMode}, resumeId=${typeof busResumeId === "string" ? busResumeId.slice(0, 8) : busResumeId}`);
    claudioConsole.info(`[hot-reload] Auto-continue: submitting prompt to "${sessionId}"`);
    // Write text first, then send \r after delay — same pattern as ralph.
    // After Layer C restart, Claude needs extra time to fully initialize
    // readline after --resume loads conversation history. 1500ms works
    // reliably where 500ms sometimes doesn't.
    try {
      session.pty.write(PROMPT);
      hrLog(`FIRED text write for "${sessionId}" — scheduling \\r in 1500ms`);
    } catch (e) {
      hrLog(`FAILED text write for "${sessionId}": ${e instanceof Error ? e.message : "unknown"}`);
      return;
    }
    setTimeout(() => {
      try {
        hrLog(`SENDING \\r to "${sessionId}"`);
        session.pty.write("\r");
        hrLog(`\\r sent successfully to "${sessionId}"`);
      } catch (e) {
        hrLog(`FAILED \\r write for "${sessionId}": ${e instanceof Error ? e.message : "unknown"}`);
      }
    }, 1500);
  };

  let idleCheckCount = 0;
  const isIdle = (): boolean => {
    idleCheckCount++;
    if (isActive) {
      const activity = pluginCtx.bus.get("session.activity");
      const blocking = pluginCtx.bus.get("session.blocking");
      // Parser hasn't published yet — state is unknown, not idle.
      // undefined means "no data", null means "parser says no activity".
      if (activity === undefined && blocking === undefined) {
        if (idleCheckCount <= 5 || idleCheckCount % 5 === 0) {
          hrLog(`isIdle(#${idleCheckCount}) for "${sessionId}": parser not ready (both undefined) → false`);
        }
        return false;
      }
      const result = activity == null && !blocking;
      if (idleCheckCount <= 5 || idleCheckCount % 5 === 0) {
        hrLog(`isIdle(#${idleCheckCount}) for "${sessionId}": activity=${JSON.stringify(activity)}, blocking=${blocking} → ${result}`);
      }
      return result;
    }
    // Background session: check per-session state
    const state = pluginCtx.bus.get(`sessions.${sessionId}.state`) as Record<string, unknown> | undefined;
    if (!state) {
      if (idleCheckCount <= 5 || idleCheckCount % 5 === 0) {
        hrLog(`isIdle(#${idleCheckCount}) bg "${sessionId}": no state published → false`);
      }
      return false;
    }
    const result = state.activity == null && !state.blocking;
    if (idleCheckCount <= 5 || idleCheckCount % 5 === 0) {
      hrLog(`isIdle(#${idleCheckCount}) bg "${sessionId}": activity=${JSON.stringify(state.activity)}, blocking=${state.blocking} → ${result}`);
    }
    return result;
  };

  const resetSettle = () => {
    if (settleTimer) clearTimeout(settleTimer);
    if (isIdle()) {
      hrLog(`resetSettle: "${sessionId}" is idle — starting ${SETTLE_MS}ms settle timer`);
      settleTimer = setTimeout(fire, SETTLE_MS);
    } else {
      settleTimer = null;
    }
  };

  const onSessionEvent = () => {
    if (fired) return;
    resetSettle();
  };

  // Listen for session state changes (only after startup delay)
  // Don't wire immediately — Claude needs time to load with --resume.
  hrLog(`waiting ${STARTUP_DELAY_MS}ms startup delay before checking idle for "${sessionId}"`);

  // Capture early PTY output for debugging (first 10 chunks)
  let ptyChunks = 0;
  const ptyDataHandler = (data: Buffer | string) => {
    if (ptyChunks >= 10) return;
    ptyChunks++;
    const text = typeof data === "string" ? data : data.toString("utf-8");
    const clean = text.replace(/[\x00-\x1f\x7f-\x9f]/g, ".").slice(0, 200);
    hrLog(`PTY[${sessionId}] chunk#${ptyChunks}: "${clean}"`);
  };
  try {
    (session.pty as unknown as { onData?: (cb: (d: Buffer | string) => void) => { dispose: () => void } }).onData?.(ptyDataHandler);
  } catch { /* node-pty API may differ */ }

  // Safety: give up after MAX_WAIT_MS
  maxTimer = setTimeout(() => {
    if (!fired) {
      hrLog(`TIMEOUT: auto-continue gave up after ${MAX_WAIT_MS}ms for "${sessionId}"`);
      claudioConsole.warn(`[hot-reload] Auto-continue: timeout waiting for idle in "${sessionId}"`);
      cleanup();
    }
  }, MAX_WAIT_MS);

  // After startup delay: wire event listener + start polling
  setTimeout(() => {
    if (fired) return;
    hrLog(`startup delay elapsed for "${sessionId}" — wiring idle detection`);
    pluginCtx.bus.on("session", onSessionEvent);

    // Poll every 2s as fallback (session events may not fire during --resume)
    pollTimer = setInterval(() => {
      if (fired) return;
      resetSettle();
    }, 2000);

    // First check immediately
    resetSettle();
  }, STARTUP_DELAY_MS);
}

/** Exit code that tells the shell supervisor to respawn the engine. */
const RELOAD_EXIT_CODE = 100;

async function triggerSelfReload(): Promise<void> {
  if (!ctx || reloading) return;
  reloading = true;
  ctx.bus.set("hot-reload.active", true);

  // Close watcher immediately — prevents re-entrant triggers from subsequent
  // fs.watch callbacks that can fire during the async snapshot save below.
  if (watcher) {
    watcher.close();
    watcher = null;
  }
  // Kill any pending debounce timers
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }

  claudioConsole.info("[hot-reload] Layer C: restarting engine (shell will respawn)");
  showToast({ message: "\x1b[35m↻ Engine restart…\x1b[0m", durationMs: 5000 });
  hrLog("Layer C: triggerSelfReload() called");

  const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;

  if (!manager) {
    claudioConsole.error("[hot-reload] Layer C: no session manager, falling back to Layer B");
    reloading = false;
    triggerSessionReload().catch(() => {});
    return;
  }

  // Per-session activity check: find which sessions were actively working.
  // These get saved in the snapshot (not bus — bus doesn't survive restart).
  const activeSessions: string[] = [];
  for (const info of manager.list().filter(s => !s.exited)) {
    const isActive = info.id === manager.activeId;
    const activity = isActive
      ? ctx.bus.get("session.activity")
      : (ctx.bus.get(`sessions.${info.id}.state`) as Record<string, unknown> | undefined)?.activity;
    if (activity != null) {
      activeSessions.push(info.id);
    }
  }
  hrLog(`Layer C: ${activeSessions.length} active sessions: ${activeSessions.join(", ") || "(none)"}`);

  const extras: SaveExtras = {
    profile: pluginProfile,
    identity: pluginIdentity,
    debug: pluginDebug,
    autoContinueSessions: activeSessions.length > 0 ? activeSessions : undefined,
  };

  try {
    hrLog(`Layer C: saving snapshot with autoContinueSessions=${JSON.stringify(extras.autoContinueSessions)}`);
    await saveSnapshot(manager, ctx.bus, extras);
    hrLog(`Layer C: snapshot saved to ${SNAPSHOT_PATH}`);
    claudioConsole.info(`[hot-reload] Snapshot saved to ${SNAPSHOT_PATH}`);
  } catch (err: unknown) {
    claudioConsole.error(`[hot-reload] Snapshot failed: ${err instanceof Error ? err.message : "unknown"}, falling back to Layer B`);
    reloading = false;
    triggerSessionReload().catch(() => {});
    return;
  }

  // Exit with reload code — shell supervisor will respawn us
  // (watcher already closed at top of this function)
  claudioConsole.info("[hot-reload] Exiting for shell respawn");
  process.exit(RELOAD_EXIT_CODE);
}

// ── Debounced change handler ────────────────────────────────

const LEVEL_PRIORITY: Record<ReloadLevel, number> = { web: 0, session: 1, self: 2 };

function onFileChange(filename: string | null): void {
  if (!filename || reloading) return;

  const level = categorizeChange(filename);
  if (!level) return;

  // Track this file for content-hash check at debounce fire
  pendingChangedFiles.add(filename.replace(/\\/g, "/"));

  // Escalate to highest level seen during debounce window
  if (!pendingLevel || LEVEL_PRIORITY[level] > LEVEL_PRIORITY[pendingLevel]) {
    pendingLevel = level;
  }

  // Reset debounce timer (750ms — gives tsc time to finish writing all files)
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    const rawLevel = pendingLevel;
    const changedFiles = new Set(pendingChangedFiles);
    pendingLevel = null;
    pendingChangedFiles.clear();
    debounceTimer = null;

    if (!rawLevel) return;

    // Content-hash check: re-categorize only files whose content actually changed
    hrLog(`debounce fired: rawLevel=${rawLevel}, ${changedFiles.size} files: ${[...changedFiles].join(", ")}`);
    let effectiveLevel: ReloadLevel | null = null;
    const actuallyChanged: string[] = [];
    const unchanged: string[] = [];
    for (const file of changedFiles) {
      if (!contentChanged(file)) { unchanged.push(file); continue; } // tsc re-wrote same bytes, skip
      actuallyChanged.push(file);
      const fileLevel = categorizeChange(file);
      if (!fileLevel) continue;
      if (!effectiveLevel || LEVEL_PRIORITY[fileLevel] > LEVEL_PRIORITY[effectiveLevel]) {
        effectiveLevel = fileLevel;
      }
    }

    if (!effectiveLevel) {
      hrLog(`SKIPPED: all ${changedFiles.size} files had identical content: ${unchanged.join(", ")}`);
      claudioConsole.info("[hot-reload] All changed files had identical content, skipping reload");
      return;
    }

    hrLog(`TRIGGERING: level=${effectiveLevel} (raw=${rawLevel}), changed=${actuallyChanged.join(", ")}, unchanged=${unchanged.join(", ")}`);
    claudioConsole.info(`[hot-reload] Content changes detected, effective level: ${effectiveLevel} (raw: ${rawLevel})`);

    // Apply flag constraints
    if (webOnly && effectiveLevel !== "web") {
      triggerWebRefresh();
      return;
    }
    if (noSelf && effectiveLevel === "self") {
      triggerSessionReload().catch(() => {});
      return;
    }

    switch (effectiveLevel) {
      case "web":
        triggerWebRefresh();
        break;
      case "session":
        triggerSessionReload().catch(() => {});
        break;
      case "self":
        triggerSelfReload().catch(() => {});
        break;
    }
  }, 750);
}

// ── Plugin definition ───────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "hot-reload",
  description: "Dev hot reload",
  order: { priority: -40, before: ["web-server"] },

  flags: [
    { name: "--dev", type: "boolean", description: "Enable hot reload (watches dist/ for changes)", default: true },
    { name: "--no-dev", type: "boolean", description: "Disable hot reload watcher", default: false },
    { name: "--dev-web-only", type: "boolean", description: "Hot reload: only refresh web clients (Layer A)", default: false },
    { name: "--dev-no-self", type: "boolean", description: "Hot reload: skip self-restart (Layers A+B only)", default: false },
  ],

  async init(pluginCtx) {
    devMode = pluginCtx.flags["--dev"] === true && pluginCtx.flags["--no-dev"] !== true;
    if (!devMode) return;

    ctx = pluginCtx;
    webOnly = pluginCtx.flags["--dev-web-only"] === true;
    noSelf = pluginCtx.flags["--dev-no-self"] === true;

    pluginProfile = pluginCtx.profile;
    pluginDebug = pluginCtx.flags["--claudio-debug"] === true;

    // After Layer C restart: check which sessions were marked for auto-continue.
    // core.ts restores snapshot.autoContinueSessions → bus before plugin init.
    const autoContinueSessions = pluginCtx.bus.get("hot-reload.autoContinueSessions") as string[] | undefined;
    hrLog(`init(): autoContinueSessions = ${JSON.stringify(autoContinueSessions)}`);
    if (autoContinueSessions && autoContinueSessions.length > 0) {
      pluginCtx.bus.set("hot-reload.autoContinueSessions", undefined);
      claudioConsole.info(`[hot-reload] Layer C restore: ${autoContinueSessions.length} session(s) to auto-continue`);
      hrLog(`init(): will auto-continue: ${autoContinueSessions.join(", ")}`);

      // Track which sessions we've handled
      const remaining = new Set(autoContinueSessions);

      // Poll for sessions to appear (snapshot restores them async)
      let attempts = 0;
      const interval = setInterval(() => {
        attempts++;
        if (attempts > 60 || remaining.size === 0) { // 30s max or all done
          clearInterval(interval);
          if (remaining.size > 0) {
            hrLog(`init(): TIMEOUT — never found sessions: ${[...remaining].join(", ")}`);
            claudioConsole.warn(`[hot-reload] Layer C auto-continue: timed out for: ${[...remaining].join(", ")}`);
          }
          return;
        }

        const manager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (!manager) { if (attempts <= 3) hrLog(`init(): poll #${attempts} — no session manager yet`); return; }

        for (const sessionId of [...remaining]) {
          const session = manager.sessions.get(sessionId);
          if (!session || (session as unknown as { exitCode?: number }).exitCode !== undefined) continue;

          // Session is up — schedule auto-continue
          remaining.delete(sessionId);
          const isActive = sessionId === manager.activeId;
          hrLog(`init(): poll #${attempts} — session "${sessionId}" is up (active=${isActive}), scheduling auto-continue`);
          claudioConsole.info(`[hot-reload] Layer C restore: session "${sessionId}" is up, scheduling auto-continue`);
          scheduleAutoContinue(sessionId, session, isActive, pluginCtx);
        }

        if (remaining.size === 0) clearInterval(interval);
      }, 500);
    } else {
      hrLog("init(): no sessions marked for auto-continue");
    }

    // Manual test trigger: set "hot-reload.testAutoContinue" on bus to fire auto-continue
    pluginCtx.bus.on("hot-reload", () => {
      const testFlag = pluginCtx.bus.get("hot-reload.testAutoContinue") as boolean;
      if (!testFlag) return;
      pluginCtx.bus.set("hot-reload.testAutoContinue", false);
      hrLog("TEST TRIGGER: manually firing auto-continue");
      const manager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
      if (!manager?.activeId) { hrLog("TEST TRIGGER: no active session"); return; }
      const session = manager.sessions.get(manager.activeId);
      if (!session) { hrLog("TEST TRIGGER: session not found"); return; }
      scheduleAutoContinue(manager.activeId, session, true, pluginCtx);
    });

    // Resolve dist/ directory from current file location
    // In dist: dist/builtin/hot-reload.js → go up 2 levels = dist/
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    distDir = path.resolve(__dirname, "..");

    // Seed content hash cache so we can detect actual changes vs tsc re-writes
    seedHashCache(distDir);
    claudioConsole.info(`[hot-reload] Watching ${distDir} (web-only: ${webOnly}, no-self: ${noSelf}, cached ${hashCache.size} files, v2-instrumented)`);

    try {
      watcher = watch(distDir, { recursive: true }, (_event, filename) => {
        if (typeof filename === "string") onFileChange(filename);
      });

      watcher.on("error", (err) => {
        claudioConsole.warn(`[hot-reload] Watcher error: ${err.message}`);
      });
    } catch (err: unknown) {
      claudioConsole.warn(`[hot-reload] Failed to start watcher: ${err instanceof Error ? err.message : "unknown"}`);
    }
  },

  onStdin(data: string): string | null {
    // Any user keystroke cancels pending auto-continue for the active session
    if (pendingAutoContinues.size > 0 && ctx) {
      const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;
      const activeId = manager?.activeId;
      if (activeId) {
        const cancel = pendingAutoContinues.get(activeId);
        if (cancel) cancel();
      }
    }
    return data; // pass through unchanged
  },

  async destroy() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (watcher) { watcher.close(); watcher = null; }
    hashCache.clear();
    pendingChangedFiles.clear();
    pendingAutoContinues.clear();
    ctx = null;
  },
};

export default plugin;
