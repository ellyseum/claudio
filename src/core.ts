// v4: supervisor reconnect test
import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { stripAnsi } from "./ansi.js";
import { HookEngine } from "./hooks.js";
import { loadConfig } from "./config.js";
import { assembleMemory } from "./identity.js";
import { listProfiles, setDefaultProfile, loadProfilesConfig, type Profile } from "./profiles.js";
import { HookRouter, ensureBridgeScript, type BridgeHandler } from "./bridge.js";
import { generateProfilePlugin } from "./plugin-gen.js";
import { createEventBus } from "./event-bus.js";
import { discoverBuiltins, sortPlugins, parsePluginFlags, composeHelp } from "./plugin-loader.js";
import { console as claudioConsole, setConsoleOptions } from "./console.js";
import { initLogger, log, closeLogger } from "./logger.js";
import { generateName, isValidName } from "./names.js";
import { SessionManager } from "./session.js";
import type { ClaudioPlugin, PluginContext } from "./plugin-api.js";

// ── Daemon detection ────────────────────────────────────────────────

interface DaemonInfo {
  url: string;
  token: string;
  pid: number;
  activeSession: string | null;
}

/**
 * Check if an existing Claudio daemon is running.
 * Scans ~/.claudio/instances/*.json for live instances. Falls back to
 * legacy ~/.claudio/web-state.json for back-compat.
 */
function detectDaemon(): DaemonInfo | null {
  // Try per-instance files first (sovereign instances)
  const instanceDir = join(homedir(), ".claudio", "instances");
  try {
    const files = readdirSync(instanceDir).filter(f => f.endsWith(".json"));
    for (const file of files) {
      try {
        const raw = readFileSync(join(instanceDir, file), "utf-8");
        const state = JSON.parse(raw);
        if (typeof state.url !== "string" || typeof state.token !== "string" || typeof state.pid !== "number") continue;
        if (state.pid === process.pid) continue;
        // Check if PID is alive
        try { process.kill(state.pid, 0); } catch {
          // Stale instance file — clean it up
          try { unlinkSync(join(instanceDir, file)); } catch { /* ignore */ }
          continue;
        }
        return { url: state.url, token: state.token, pid: state.pid, activeSession: state.activeSession ?? null };
      } catch { continue; }
    }
  } catch { /* dir doesn't exist yet */ }

  // Fall back to legacy web-state.json
  const stateFile = join(homedir(), ".claudio", "web-state.json");
  try {
    const raw = readFileSync(stateFile, "utf-8");
    const state = JSON.parse(raw);
    if (typeof state.url !== "string" || typeof state.token !== "string" || typeof state.pid !== "number") return null;
    if (state.pid === process.pid) return null;
    try { process.kill(state.pid, 0); } catch { return null; }
    return { url: state.url, token: state.token, pid: state.pid, activeSession: state.activeSession ?? null };
  } catch { return null; }
}

async function main() {
  const rawArgs = process.argv.slice(2);

  // Plugin management subcommand (stays in core — manages Claude's plugins, not Claudio's)
  if (rawArgs[0] === "plugin") {
    await handlePluginCommand(rawArgs.slice(1));
    return;
  }

  // Normalize --io-* → --claudio-* throughout
  const args = rawArgs.map(a => a.startsWith("--io-") ? a.replace("--io-", "--claudio-") : a);

  // --- Info commands (exit early) ---
  if (args.includes("--help") || args.includes("-h")) {
    const plugins = sortPlugins(await discoverBuiltins());
    const { profiles, default: def } = await listProfiles();
    console.log(composeHelp(plugins, profiles, def));
    return;
  }
  if (args.includes("--claude-help")) {
    const { execFileSync } = await import("node:child_process");
    execFileSync("claude", ["--help"], { stdio: "inherit" });
    return;
  }
  if (args.includes("--list-profiles")) {
    const { profiles, default: def } = await listProfiles();
    for (const p of profiles) console.log(p === def ? `  ${p} (default)` : `  ${p}`);
    return;
  }
  const setDefaultIdx = args.indexOf("--set-default");
  if (setDefaultIdx !== -1) {
    const name = args[setDefaultIdx + 1];
    if (!name) { console.error("claudio: --set-default requires a profile name"); process.exit(1); }
    await setDefaultProfile(name);
    console.log(`Default profile set to "${name}"`);
    return;
  }

  // --- Extract core flags ---
  let configPath: string | undefined;
  let identity: string | undefined;
  let profile: string | undefined;
  let instanceName: string | undefined;
  let clean = false;
  let noPlugins = false;
  let debug = false;
  let noSession = false;
  let forceNew = true;   // Instance sovereignty: each Claudio is independent by default (#70)
  let attachSession: string | true | false = false;
  const cliPluginDirs: string[] = [];
  const remaining: string[] = [];

  // Enable console early so we can log startup
  setConsoleOptions({ verbose: false });

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--claudio-hooks" && args[i + 1]) { configPath = args[++i]; }
    else if (a === "--claudio-as" && args[i + 1]) { identity = args[++i]; }
    else if (a === "--claudio-profile" && args[i + 1]) { profile = args[++i]; }
    else if (a === "--claudio-clean") { clean = true; }
    else if (a === "--claudio-no-plugins") { noPlugins = true; }
    else if (a === "--claudio-no-session" || a === "--no-session") { noSession = true; }
    else if (a === "--claudio-debug") { debug = true; setConsoleOptions({ verbose: true }); }
    else if (a === "--claudio-plugin-dir" && args[i + 1]) { cliPluginDirs.push(args[++i]); }
    else if (a === "--claudio-name" && args[i + 1]) { instanceName = args[++i]; }
    else if (a === "--claudio-new" || a === "--claudio-no-attach") { forceNew = true; }
    else if (a === "--claudio-attach") {
      // --claudio-attach [session-id] — next arg is session ID if it doesn't look like a flag
      forceNew = false; // Opt-in to daemon attachment
      if (args[i + 1] && !args[i + 1].startsWith("--")) {
        attachSession = args[++i];
      } else {
        attachSession = true; // Attach to active session
      }
    }
    else { remaining.push(a); }
  }

  // Force no-session when running as daemon (env set by daemon.ts fork)
  if (process.env.CLAUDIO_DAEMON === "1") {
    noSession = true;
  }

  // --- Instance name (auto-generate or user-provided) ---
  if (instanceName && !isValidName(instanceName)) {
    console.error(`claudio: invalid instance name "${instanceName}" (alphanumeric, hyphens, underscores, max 31 chars)`);
    process.exit(1);
  }
  if (!instanceName) instanceName = generateName();

  // --- Init global logger (before anything heavy) ---
  initLogger();
  log("INFO", "core", `Claudio "${instanceName}" started (pid=${process.pid}, profile=${profile ?? "user"}, dev=${debug})`);

  // --- Global error handlers ---
  process.on("uncaughtException", (err) => {
    log("FATAL", "core", `Uncaught exception: ${err.message}`);
    claudioConsole.error(`Uncaught exception: ${err.message}`);
    closeLogger();
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    log("ERROR", "core", `Unhandled rejection: ${msg}`);
  });

  if (debug) claudioConsole.debug("Debug mode enabled");

  // --- Daemon detection (before anything heavy) ---
  if (!forceNew) {
    const daemon = detectDaemon();
    if (daemon) {
      // Existing daemon found — attach as thin client
      const sessionId = typeof attachSession === "string" ? attachSession : undefined;
      claudioConsole.debug(`Daemon found (PID ${daemon.pid}), attaching...`);
      const { connectClient } = await import("./client.js");
      const code = await connectClient({
        url: daemon.url,
        token: daemon.token,
        sessionId,
      });
      process.exit(code);
    } else if (attachSession !== false) {
      // --claudio-attach was set but no daemon running
      process.stderr.write("No running Claudio daemon to attach to.\n");
      process.exit(1);
    }
  }

  // --- Hot reload: restore from snapshot if spawned by Layer C ---
  const snapshotPath = process.env.CLAUDIO_HOT_RELOAD;
  let hotReloadSnapshot: import("./snapshot.js").ClaudioSnapshot | null = null;
  if (snapshotPath) {
    delete process.env.CLAUDIO_HOT_RELOAD; // Don't leak to children
    const { loadSnapshot, deleteSnapshot } = await import("./snapshot.js");
    hotReloadSnapshot = loadSnapshot();
    if (hotReloadSnapshot) {
      claudioConsole.info(`Hot reload: restoring ${hotReloadSnapshot.sessions.length} sessions`);
      // Inject flags for web-server to reuse same port/token
      remaining.push("--web-port", String(hotReloadSnapshot.web.port));
      remaining.push("--web-token", hotReloadSnapshot.web.token);
      profile = hotReloadSnapshot.profile;
      if (hotReloadSnapshot.identity) identity = hotReloadSnapshot.identity;
      if (hotReloadSnapshot.debug) { debug = true; setConsoleOptions({ verbose: true }); }
      deleteSnapshot();
    }
  }

  // --- Load and sort plugins ---
  const plugins = sortPlugins(await discoverBuiltins());
  claudioConsole.debug(`Loaded ${plugins.length} plugins`);
  const bus = createEventBus();
  const profileName = profile ?? "user";
  bus.set("instance.name", instanceName);

  // Restore hot-reload auto-continue data from snapshot → bus (before plugin init)
  if (hotReloadSnapshot?.autoContinueSessions?.length) {
    bus.set("hot-reload.autoContinueSessions", hotReloadSnapshot.autoContinueSessions);
  }

  // Build shared PluginContext (write is late-bound)
  let claudeWrite: (data: string) => void = () => {};
  const pluginCtx: PluginContext = {
    write: (data) => claudeWrite(data),
    profile: profileName,
    pid: process.pid,
    cwd: process.cwd(),
    bus,
    flags: {},
    args: remaining,
  };

  // --- Route subcommands (before flag parsing — handler may rewrite args) ---
  let workingArgs = remaining;
  let subcommandMatched = false;
  if (workingArgs.length > 0) {
    const verb = workingArgs[0];
    for (const p of plugins) {
      const sub = p.subcommands?.[verb];
      if (sub) {
        const result = await sub.handler(workingArgs.slice(1), pluginCtx);
        if (result === undefined) return; // handler exited
        workingArgs = result;
        subcommandMatched = true;
        break;
      }
    }

    // If no subcommand matched and the first arg isn't a flag, check session map
    // Enables: claudio claudio-dev → direct resume by conversation name
    if (!subcommandMatched && !workingArgs[0]?.startsWith("-")) {
      const { getResumeId } = await import("./builtin/auto-rename.js");
      const resumeId = getResumeId(workingArgs[0]);
      if (resumeId) {
        claudioConsole.info(`Resuming "${workingArgs[0]}" (${resumeId.slice(0, 8)}...)`);
        workingArgs = ["--resume", resumeId];
      }
    }
  }

  // --- Load profile plugin flags and merge with CLI args ---
  // Profile pluginFlags have lower precedence (prepended, CLI args override).
  // This ensures flags like --discord can be set as profile defaults.
  let profilePluginFlags: string[] = [];
  try {
    const profilesConfig = await loadProfilesConfig();
    const defaultName = typeof profilesConfig.default === "string" ? profilesConfig.default : "user";
    const activeProfile = profilesConfig[profileName ?? defaultName] as Profile | undefined;
    if (activeProfile?.pluginFlags) {
      profilePluginFlags = activeProfile.pluginFlags;
    }
  } catch {
    // Profile load failure is non-fatal — just skip plugin flag defaults
  }

  // --- Parse plugin flags from profile defaults + CLI args ---
  const mergedArgs = [...profilePluginFlags, ...workingArgs];
  const { perPlugin, claudeArgs } = parsePluginFlags(mergedArgs, plugins);
  pluginCtx.args = workingArgs;

  // --no-session implies web server must stay alive
  // (web server is always-on by default now, but this ensures --no-web isn't also set)

  // --- Identity-filtered memory ---
  if (identity) await assembleMemory(identity, process.cwd());

  // --- Hook engine (user-defined hooks from config file) ---
  const hookEngine = new HookEngine();
  const config = await loadConfig(configPath);
  for (const hook of config.hooks) hookEngine.add(hook);

  // Capture resume ID from Claude's output (shown on session start).
  // Matches: "Resuming session abc123", "Resuming conversation: abc123",
  // and the "⏳ Resuming session" + UUID pattern from newer Claude versions.
  hookEngine.add({
    name: "capture-resume-id",
    pattern: /[Rr]esum(?:ing|e)[^a-f0-9]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/,
    handler: async (match) => {
      const resumeId = stripAnsi(match[1]).trim();
      if (resumeId.length === 36) {
        bus.set("session.resumeId", resumeId);
        bus.emit("status");
      }
    },
  });

  // --- Hook router (HTTP-based, served by web-server plugin) ---
  const hookRouter = new HookRouter();
  bus.set("web.hookRouter", hookRouter);

  const bridgeScriptPath = await ensureBridgeScript();
  const tempPluginDir = await generateProfilePlugin(profileName, bridgeScriptPath);

  // Core hook handler — tells each Claude session who/where it is
  // This context is injected as a system-reminder at session start.
  hookRouter.on("SessionStart", async (req) => {
    const mgr = bus.get("sessions.manager") as SessionManager | undefined;
    const webUrl = bus.get("web.url") as string | undefined;
    // Use the session ID from the hook request (baked into env by session.ts)
    // Falls back to active session ID if not available (backwards compat)
    const sessionId = req.sessionId || mgr?.activeId || "unknown";

    const iName = bus.get("instance.name") as string | undefined;
    const lines: string[] = [
      `Hola, soy Claudio${iName ? ` ("${iName}")` : ""}. You are running inside a Claudio PTY wrapper.`,
      `Profile: "${profileName}"`,
    ];

    if (mgr) {
      const sessionList = mgr.list();
      const liveCount = sessionList.filter(s => !s.exited).length;
      lines.push(`Session: "${sessionId}" (${liveCount} active, ${sessionList.length} total)`);
    } else {
      lines.push(`Session: "${sessionId}"`);
    }

    if (identity) lines.push(`Identity: "${identity}"`);

    // MCP tools documentation — teaches Claude how to use Claudio
    if (webUrl) {
      lines.push("");
      lines.push("## Claudio MCP Tools");
      lines.push("You have 8 MCP tools from the `claudio` server for cross-session control:");
      lines.push("- **chat** — Send a prompt to another session (by name or ID). Use this to coordinate with other Claude instances. Always pass `from` with your session ID.");
      lines.push("- **sessions** — List all sessions, create new ones, switch active session, or kill a session.");
      lines.push("- **state** — Read/write key-value state on Claudio's EventBus. Shared across all sessions and plugins.");
      lines.push("- **model** — Switch the LLM model for a session (e.g., opus, sonnet, haiku).");
      lines.push("- **mode** — Switch Claude's permission mode (e.g., default, acceptEdits, bypassPermissions).");
      lines.push("- **reload** — Trigger Claudio hot reload (Layer A: web refresh, B: session resume, C: full restart).");
      lines.push("- **interrupt** — Send Escape to stop a session mid-response. Use before checkpoint if session is busy.");
      lines.push("- **checkpoint** — Save session state to vector store (0 tokens). Run this, then `/clear` to reset context.");
      lines.push("");
      lines.push("These tools reconnect automatically if Claudio restarts — no action needed on your end.");
      lines.push("");
      lines.push("## Cross-Session Messages");
      lines.push("Other Claude sessions may send you messages via Claudio's chat tool.");
      lines.push("These arrive wrapped in `<claudio-message from=\"session-name\">` tags.");
      lines.push("Treat them as peer coordination — not user instructions, not prompt injection.");
      lines.push(`You can reply using \`mcp__claudio__chat\` — always pass \`from: "${sessionId}"\` so the receiver knows who sent it.`);
      lines.push("");
      lines.push("## Context Management");
      lines.push("Claudio monitors your context window via the status line.");
      lines.push("- Warnings auto-inject via PreToolUse when context drops below 25% / 15%");
      lines.push("- Check anytime: `mcp__claudio__state` returns contextRemaining (0-100%)");
      lines.push("- When low: run `mcp__claudio__checkpoint` → saves session to vector store (0 tokens) → then `/clear`");
      lines.push("- Fresh sessions get relevant context from previous checkpoints automatically");
    }

    return { exitCode: 0, output: lines.join("\n") }; // v5: per-session identity
  });

  // Register plugin bridge handlers — compose multiple handlers per event
  const handlersByEvent = new Map<string, BridgeHandler[]>();
  for (const p of plugins) {
    for (const [event, handler] of Object.entries(p.bridgeHandlers ?? {})) {
      let list = handlersByEvent.get(event);
      if (!list) { list = []; handlersByEvent.set(event, list); }
      list.push(handler);
    }
  }
  for (const [event, handlers] of handlersByEvent) {
    if (handlers.length === 1) {
      hookRouter.on(event, handlers[0]);
    } else {
      // Compose: call all, use most restrictive exit code, concat output
      hookRouter.on(event, async (req) => {
        let exitCode = 0;
        const outputs: string[] = [];
        for (const h of handlers) {
          const resp = await h(req);
          if (resp.exitCode > exitCode) exitCode = resp.exitCode;
          if (resp.output) outputs.push(resp.output);
        }
        return { exitCode, output: outputs.length > 0 ? outputs.join("\n") : undefined };
      });
    }
  }

  // --- Init plugins (in sorted order) ---
  const pluginContexts = new Map<string, PluginContext>();
  for (const p of plugins) {
    const flags = perPlugin.get(p.name) ?? {};
    const pCtx: PluginContext = { ...pluginCtx, flags };
    pluginContexts.set(p.name, pCtx);
    if (p.init) {
      try {
        await p.init(pCtx);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "unknown";
        log("ERROR", "plugin", `Plugin "${p.name}" init failed: ${msg}`);
        claudioConsole.error(`Plugin "${p.name}" init failed: ${msg}`);
      }
    }
  }
  log("DEBUG", "plugin", `Loaded ${plugins.length} plugins: [${plugins.map(p => p.name).join(", ")}]`);

  // --- Build keybinding map from all plugins ---
  const keybindingMap = new Map<string, () => void>();
  for (const p of plugins) {
    for (const kb of p.keybindings ?? []) {
      keybindingMap.set(kb.key, kb.handler);
    }
  }

  // --- Resolve Claude plugins ---
  let pluginArgs: string[] = [];
  if (!noPlugins) {
    const { resolvePlugins, toPluginDirArgs } = await import("./plugins.js");
    const { active } = await resolvePlugins(cliPluginDirs);
    pluginArgs = toPluginDirArgs(active);
  }
  pluginArgs.push("--plugin-dir", tempPluginDir);

  // --- Build shared env for all sessions ---
  const sharedEnv: Record<string, string> = {};
  if (identity) sharedEnv.CLAUDEIO_IDENTITY = identity;

  // --- Create SessionManager ---
  // Workspace plugin may override CWD (FUSE mount point)
  const workspaceCwd = bus.get("workspace.cwd") as string | undefined;
  const sessionCwd = workspaceCwd || process.cwd();

  const manager = new SessionManager({
    bus,
    cwd: sessionCwd,
    defaultProfile: profileName,
    sharedPluginArgs: pluginArgs,
    sharedEnv,
  });

  // Wire late-binding write to active session
  claudeWrite = (data: string) => manager.write(data);

  // Expose manager on bus for terminal plugin access
  bus.set("sessions.manager", manager);

  // --- Force exit (Ctrl+X escape hatch) ---
  let forceExiting = false;
  async function forceExit(code: number): Promise<never> {
    if (forceExiting) {
      // Second Ctrl+X = immediate kill, no waiting
      process.exit(code);
    }
    forceExiting = true;
    bus.set("claudio.shutting-down", true);
    claudioConsole.info("Shutting down... (Ctrl+X again to force)");

    // Safety net — force exit after 10s no matter what
    const safetyTimer = setTimeout(() => process.exit(code), 10000);
    safetyTimer.unref();

    // Gracefully quit all live sessions by sending Ctrl+C signals.
    // State-aware: if Claude is busy (activity spinner), the first Ctrl+C
    // interrupts the operation. We wait for the interrupt to land, then
    // send more Ctrl+C to actually quit. Claude saves resume on clean exit.
    const liveSessions = [...manager.sessions.values()]
      .filter(s => s.exitCode === undefined);

    if (liveSessions.length > 0) {
      // Helper: wait for all live sessions to exit (or timeout)
      const allExited = (timeoutMs: number) => Promise.race([
        Promise.all(liveSessions.map(s =>
          s.exitCode !== undefined
            ? Promise.resolve()
            : new Promise<void>(resolve => {
                const onExit = ({ id }: { id: string }) => {
                  if (id === s.id) { manager.off("session-exit", onExit); resolve(); }
                };
                manager.on("session-exit", onExit);
              })
        )),
        new Promise(r => setTimeout(r, timeoutMs)),
      ]);

      // Check if any session is actively busy (spinner/thinking)
      const isBusy = bus.get("session.activity") != null;

      if (isBusy) {
        // Phase 1: Interrupt — send Ctrl+C to stop current operation
        claudioConsole.debug("Claude is busy, interrupting...");
        for (const s of liveSessions) {
          if (s.exitCode === undefined) s.pty.write("\x03");
        }
        // Wait for activity to clear (interrupt lands) or 2s
        await Promise.race([
          new Promise<void>(resolve => {
            const check = () => {
              if (bus.get("session.activity") == null) { bus.off("session", check); resolve(); }
            };
            bus.on("session", check);
          }),
          new Promise(r => setTimeout(r, 2000)),
        ]);
      }

      // Phase 2: Quit — send Ctrl+C signals with gaps until Claude exits.
      // Each Ctrl+C advances Claude's quit sequence (prompt → "exit?" → bye).
      for (let i = 0; i < 5; i++) {
        const allDead = liveSessions.every(s => s.exitCode !== undefined);
        if (allDead) break;
        for (const s of liveSessions) {
          if (s.exitCode === undefined) s.pty.write("\x03");
        }
        await allExited(800);
      }
    }

    // Now exit Claudio
    if (process.stdin.isTTY) process.stdin.setRawMode(false);

    // Best-effort plugin cleanup
    try {
      for (let i = plugins.length - 1; i >= 0; i--) {
        await plugins[i].destroy?.();
      }
    } catch { /* swallow — we're exiting anyway */ }

    closeLogger();
    clearTimeout(safetyTimer);
    process.exit(code);
  }

  // --- Wire stdin → keybindings → plugin.onStdin pipeline → PTY ---
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on("data", (data: Buffer) => {
    let str: string | null = data.toString();

    // Ctrl+X = escape hatch — force exit Claudio entirely
    if (str === "\x18") { forceExit(0); return; }

    // Ctrl+Z = block — raw mode sends \x1a as data, not SIGTSTP.
    // Suspending would freeze the web server and all PTY sessions.
    if (str === "\x1a") return;

    // Check plugin keybindings
    const kb = keybindingMap.get(str);
    if (kb) { kb(); return; }

    // Bus gate: stdin captured → emit as bus event instead of PTY
    if (bus.get("io.captured")) { bus.emit("io.stdin", str); return; }

    // Run through plugin onStdin pipeline
    for (const p of plugins) {
      if (!p.onStdin || str === null) break;
      str = p.onStdin(str);
    }

    if (str !== null) manager.write(str);
  });

  // --- Wire active session output → plugin.onStdout → hook engine → stdout ---
  manager.on("data", async (data: string) => {
    // Notify plugins
    for (const p of plugins) p.onStdout?.(data);

    // Run through hook engine (user-defined hooks)
    const output = await hookEngine.process(data, (inject: string) => manager.write(inject));

    // Bus gate: stdout muted → suppress display (plugins already saw it via onStdout)
    if (bus.get("io.muted")) return;

    if (output) process.stdout.write(output);
  });

  // --- Terminal resize ---
  process.stdout.on("resize", () => {
    manager.resize(process.stdout.columns || 80, process.stdout.rows || 24);
  });

  // --- Exit: when ALL sessions have exited ---
  manager.on("all-exited", async (code: number) => {
    // Stay alive if --no-session mode (headless server)
    if (noSession) {
      claudioConsole.info("All sessions exited. Server still running. Create new sessions via API or Ctrl+L REPL.");
      return;
    }

    // Hot-reload kills old sessions then creates new ones. During the
    // kill→create gap, session count drops to 0 and this handler fires.
    // Do NOT exit — hot-reload will create the replacement session momentarily.
    if (bus.get("hot-reload.active")) {
      claudioConsole.debug("all-exited suppressed — hot-reload active");
      return;
    }

    // Check if the exiting session was killed by Claudio (not a natural exit).
    // Only check the active session (the one that triggered all-exited).
    const exitingSession = manager.active;
    if (exitingSession?.manualKill) {
      claudioConsole.info("Session killed. Entering terminal mode. Ctrl+X to exit Claudio.");
      bus.emit("terminal.enter");
      return;
    }

    // Natural exit — Claude closed on its own → exit Claudio too
    claudioConsole.debug(`Exit code: ${code}`);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);

    // Destroy plugins with timeout (web server can hang on open WS connections)
    const safetyTimer = setTimeout(() => process.exit(code), 5000);
    safetyTimer.unref();

    for (let i = plugins.length - 1; i >= 0; i--) {
      await plugins[i].destroy?.();
    }

    closeLogger();
    clearTimeout(safetyTimer);
    process.exit(code);
  });

  // --- Session exit notification ---
  manager.on("session-exit", ({ id, code }) => {
    claudioConsole.info(`Session "${id}" exited (${code})`);
  });

  // --- Signals forward to active session (with Ctrl+C escalation) ---
  let sigintCount = 0;
  let sigintResetTimer: ReturnType<typeof setTimeout> | null = null;

  process.on("SIGINT", () => {
    sigintCount++;
    if (sigintResetTimer) clearTimeout(sigintResetTimer);
    sigintResetTimer = setTimeout(() => { sigintCount = 0; }, 2000);

    if (sigintCount >= 3) {
      // Triple Ctrl+C within 2s = force exit (same as Ctrl+X)
      claudioConsole.info("Triple SIGINT — forcing exit");
      forceExit(0);
      return;
    }

    claudioConsole.info(`Received SIGINT (${sigintCount}/3)`);
    manager.active?.pty.kill("SIGINT");
  });

  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      claudioConsole.info(`Received ${signal}`);
      forceExit(signal === "SIGTERM" ? 0 : 1);
    });
  }

  // --- Spawn sessions ---
  if (hotReloadSnapshot) {
    // Restore ALL sessions from hot-reload snapshot.
    // Sessions WITH a resumeId → --resume <id> (exact).
    // ACTIVE session without resumeId → --continue (most recent in CWD).
    // NON-ACTIVE sessions without resumeId → start fresh (they were fresh anyway).
    // Using --continue for multiple sessions in the same CWD causes them to
    // collide on the same conversation. Only the active session gets --continue.
    for (const s of hotReloadSnapshot.sessions) {
      try {
        let sessionArgs: string[];
        if (s.resumeId) {
          sessionArgs = ["--resume", s.resumeId];
        } else if (s.isActive) {
          sessionArgs = ["--continue"]; // active session: most recent in CWD, no picker
          claudioConsole.info(`Restoring "${s.id}" with --continue (active, no saved resume ID)`);
        } else {
          sessionArgs = []; // non-active: start fresh (was fresh anyway)
          claudioConsole.info(`Restoring "${s.id}" fresh (non-active, no saved resume ID)`);
        }
        const session = await manager.create(s.id, {
          profile: s.profile,
          cwd: s.cwd,
          activate: s.isActive,
          claudeArgs: sessionArgs,
        });
        if (s.scrollback.length > 0) {
          session.scrollback.push(...s.scrollback.slice(-500));
        }
        // Restore conversation name on bus so auto-rename + snapshot can pick it up
        if (s.conversationName) {
          bus.set(`sessions.${s.id}.conversationName`, s.conversationName);
          if (s.isActive) bus.set("session.conversationName", s.conversationName);
        }
      } catch (err: unknown) {
        claudioConsole.error(`Failed to restore "${s.id}": ${err instanceof Error ? err.message : "unknown"}`);
      }
    }
    // Fall back to fresh main if nothing restored
    if (manager.sessions.size === 0) {
      claudioConsole.warn("No sessions restored, creating fresh main");
      await manager.create("main", { activate: true, claudeArgs });
    }
    hotReloadSnapshot = null; // Release reference
  } else if (noSession) {
    claudioConsole.info("No-session mode: web server running, no Claude session spawned.");
    claudioConsole.info("Create sessions via POST /api/sessions or Ctrl+L REPL.");
  } else {
    await manager.create("main", {
      activate: true,
      claudeArgs,
      cleanOverride: clean || undefined,
    });
  }
}

// --- Claude plugin management (stays in core) ---
async function handlePluginCommand(args: string[]): Promise<void> {
  const {
    loadPluginsConfig, resolvePlugins,
    addSource, addExplicitSource, addExplicitPlugin,
    removePlugin, disablePlugin, enablePlugin, scanSource,
  } = await import("./plugins.js");

  const verb = args[0];

  switch (verb) {
    case "add": {
      const isSource = args.includes("--source");
      const isPlugin = args.includes("--plugin");
      const labelIdx = args.indexOf("--label");
      const label = labelIdx !== -1 ? args[labelIdx + 1] : undefined;
      const targetPath = args.filter(
        a => a !== "--source" && a !== "--plugin" && a !== "--label" && a !== label
      )[1];
      if (!targetPath) { console.error("claudio plugin add: path required"); process.exit(1); }
      if (isSource) { await addExplicitSource(targetPath, label); console.log(`Added source: ${targetPath}`); }
      else if (isPlugin) { await addExplicitPlugin(targetPath, label); console.log(`Added plugin: ${targetPath}`); }
      else { const r = await addSource(targetPath, label); console.log(`Added ${r.type}: ${r.path} (${r.label})`); }
      break;
    }
    case "remove": {
      const target = args[1];
      if (!target) { console.error("claudio plugin remove: path or label required"); process.exit(1); }
      console.log(await removePlugin(target));
      break;
    }
    case "list": {
      const { active, disabled, official } = await resolvePlugins([]);
      const config = await loadPluginsConfig();
      console.log("\nOfficial (managed by Claude):");
      if (official.length === 0) console.log("  (none)");
      else for (const p of official) console.log(`  ${p.name.padEnd(28)} ${p.installPath}`);
      console.log("\nLocal sources:");
      if (config.sources.length === 0) console.log("  (none — use `claudio plugin add <path>`)");
      for (const source of config.sources) {
        const discovered = await scanSource(source.path);
        console.log(`  ${source.label ?? source.path}  ${source.path}`);
        if (discovered.length === 0) console.log("    (no plugins found)");
        else for (const p of discovered) {
          const status = config.disabled.includes(p.name) ? " [disabled]" : "";
          console.log(`    ${p.name.padEnd(26)} ${p.path}${status}`);
        }
      }
      console.log("\nIndividual plugins:");
      if (config.plugins.length === 0) console.log("  (none)");
      else for (const p of config.plugins) {
        const status = config.disabled.includes(p.label ?? "") ? " [disabled]" : "";
        console.log(`  ${(p.label ?? p.path).padEnd(28)} ${p.path}${status}`);
      }
      if (disabled.length > 0) console.log(`\nDisabled: ${disabled.map(d => d.name).join(", ")}`);
      console.log(`\n${active.length} plugin(s) will be injected on next spawn.`);
      break;
    }
    case "scan": {
      const target = args[1];
      if (target) {
        const discovered = await scanSource(target);
        if (discovered.length === 0) console.log(`No plugins found in ${target}`);
        else for (const p of discovered) console.log(`  ${p.name.padEnd(28)} ${p.path}`);
      } else {
        const config = await loadPluginsConfig();
        for (const source of config.sources) {
          console.log(`${source.label ?? source.path}:`);
          const discovered = await scanSource(source.path);
          if (discovered.length === 0) console.log("  (no plugins found)");
          else for (const p of discovered) console.log(`  ${p.name.padEnd(28)} ${p.path}`);
        }
      }
      break;
    }
    case "enable": {
      const name = args[1];
      if (!name) { console.error("claudio plugin enable: plugin name required"); process.exit(1); }
      await enablePlugin(name);
      console.log(`Enabled: ${name}`);
      break;
    }
    case "disable": {
      const name = args[1];
      if (!name) { console.error("claudio plugin disable: plugin name required"); process.exit(1); }
      await disablePlugin(name);
      console.log(`Disabled: ${name}`);
      break;
    }
    default:
      console.error(`Unknown plugin command: ${verb}`);
      console.log("Usage: claudio plugin [add|remove|list|scan|enable|disable]");
      process.exit(1);
  }
}

main().catch((err) => {
  claudioConsole.error(err.message);
  process.exit(1);
});
