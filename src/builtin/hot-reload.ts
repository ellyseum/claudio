/**
 * Hot Reload plugin — watches dist/ for changes and triggers graduated reloads.
 *
 * Layer A: dist/web/** → browser auto-refresh (broadcastEvent reload)
 * Layer B: dist/builtin/** (non-core) → kill + --resume all Claude sessions
 * Layer C: dist/cli.js, dist/session.js, dist/pty.js etc. → Claudio self-restart
 *
 * Gated by --dev flag. Does nothing without it.
 */

import { watch, readFileSync, readdirSync, statSync, type FSWatcher } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager } from "../session.js";
import { saveSnapshot, SNAPSHOT_PATH, type SaveExtras } from "../snapshot.js";
import { console as claudioConsole } from "../console.js";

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
  ctx.bus.emit("hot-reload.web");
}

async function triggerSessionReload(): Promise<void> {
  if (!ctx) return;

  // No web refresh here — Layer B only restarts sessions.
  // Web clients detect the WS drop and auto-reconnect on their own.

  const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;
  if (!manager) {
    claudioConsole.warn("[hot-reload] Layer B: no session manager available");
    return;
  }

  claudioConsole.info("[hot-reload] Layer B: restarting all sessions with --resume");

  // Sequential — one at a time to avoid races
  const sessionList = manager.list().filter(s => !s.exited);
  for (const info of sessionList) {
    const session = manager.sessions.get(info.id);
    if (!session) continue;

    // Get resume ID (active session: from bus; background: from session.state)
    const isActive = info.id === manager.activeId;
    const resumeId = isActive
      ? (ctx.bus.get("session.resumeId") as string | undefined)
      : (session.state.get("session.resumeId") as string | undefined);

    if (!resumeId) {
      claudioConsole.warn(`[hot-reload] Skipping "${info.id}" (no resume ID)`);
      continue;
    }

    try {
      // Kill
      manager.kill(info.id);

      // Wait for exit (10s timeout)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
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

      // Reset terminal before respawn — clears garbled state from old session
      if (isActive) {
        process.stdout.write("\x1bc"); // full terminal reset
      }

      // Respawn with --resume
      const newSession = await manager.create(info.id, {
        activate: isActive,
        claudeArgs: ["--resume", resumeId],
      });

      // Force resize to trigger Claude's UI repaint
      if (isActive && process.stdout.columns && process.stdout.rows) {
        newSession.pty.resize(process.stdout.columns, process.stdout.rows);
      }

      claudioConsole.info(`[hot-reload] Session "${info.id}" restarted`);
    } catch (err: unknown) {
      claudioConsole.error(`[hot-reload] Failed to restart "${info.id}": ${err instanceof Error ? err.message : "unknown"}`);
    }
  }
}

/** Exit code that tells the shell supervisor to respawn the engine. */
const RELOAD_EXIT_CODE = 100;

function triggerSelfReload(): void {
  if (!ctx || reloading) return;
  reloading = true;

  claudioConsole.info("[hot-reload] Layer C: restarting engine (shell will respawn)");

  const manager = ctx.bus.get("sessions.manager") as SessionManager | undefined;
  if (!manager) {
    claudioConsole.error("[hot-reload] Layer C: no session manager, falling back to Layer B");
    reloading = false;
    triggerSessionReload().catch(() => {});
    return;
  }

  const extras: SaveExtras = {
    profile: pluginProfile,
    identity: pluginIdentity,
    debug: pluginDebug,
  };

  try {
    saveSnapshot(manager, ctx.bus, extras);
    claudioConsole.info(`[hot-reload] Snapshot saved to ${SNAPSHOT_PATH}`);
  } catch (err: unknown) {
    claudioConsole.error(`[hot-reload] Snapshot failed: ${err instanceof Error ? err.message : "unknown"}, falling back to Layer B`);
    reloading = false;
    triggerSessionReload().catch(() => {});
    return;
  }

  // Close watcher before exit
  if (watcher) {
    watcher.close();
    watcher = null;
  }

  // Exit with reload code — shell supervisor will respawn us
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
    let effectiveLevel: ReloadLevel | null = null;
    for (const file of changedFiles) {
      if (!contentChanged(file)) continue; // tsc re-wrote same bytes, skip
      const fileLevel = categorizeChange(file);
      if (!fileLevel) continue;
      if (!effectiveLevel || LEVEL_PRIORITY[fileLevel] > LEVEL_PRIORITY[effectiveLevel]) {
        effectiveLevel = fileLevel;
      }
    }

    if (!effectiveLevel) {
      claudioConsole.info("[hot-reload] All changed files had identical content, skipping reload");
      return;
    }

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
        triggerSelfReload();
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

    // Resolve dist/ directory from current file location
    // In dist: dist/builtin/hot-reload.js → go up 2 levels = dist/
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    distDir = path.resolve(__dirname, "..");

    // Seed content hash cache so we can detect actual changes vs tsc re-writes
    seedHashCache(distDir);
    claudioConsole.info(`[hot-reload] Watching ${distDir} (web-only: ${webOnly}, no-self: ${noSelf}, cached ${hashCache.size} files)`);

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

  async destroy() {
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (watcher) { watcher.close(); watcher = null; }
    hashCache.clear();
    pendingChangedFiles.clear();
    ctx = null;
  },
};

export default plugin;
