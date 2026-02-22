/**
 * SessionManager — manages multiple Claude PTY sessions.
 *
 * Each session owns a ClaudeIO instance with its own profile, env, and args.
 * Exactly one session is "active" at a time — its stdout goes through the
 * plugin pipeline, and stdin routes to its PTY. Backgrounded sessions keep
 * running but their output is only buffered (scrollback).
 *
 * Bus state (session.*, status.ralph, status.session) is saved/restored
 * per-session on switch so plugins always see the active session's data.
 */

import { EventEmitter } from "node:events";
import { ClaudeIO } from "./pty.js";
import { resolveProfile, assembleSessionDir, teardownSessionDir } from "./profiles.js";
import { console as claudioConsole } from "./console.js";
import { log } from "./logger.js";
import type { EventBus } from "./event-bus.js";

export interface Session {
  id: string;
  profile: string;
  cwd: string;
  pty: ClaudeIO;
  args: string[];
  env: Record<string, string>;
  /** Saved bus entries for this session (snapshotted on switch-away) */
  state: Map<string, unknown>;
  /** Rolling output buffer for session restore (last 500 lines) */
  scrollback: string[];
  exitCode?: number;
  /** Set when session was killed via manager.kill() (not natural exit) */
  manualKill?: boolean;
  /** Headless mode: bypass permissions, auto-approve blocks, recover mode drift */
  headless?: boolean;
}

export interface SessionInfo {
  id: string;
  profile: string;
  cwd: string;
  active: boolean;
  exited: boolean;
  exitCode?: number;
}

export interface CreateSessionOptions {
  profile?: string;
  cwd?: string;
  claudeArgs?: string[];
  activate?: boolean;
  cleanOverride?: boolean;
  /** Run in headless mode: bypass permissions, block EnterPlanMode + AskUserQuestion */
  headless?: boolean;
}

export interface SessionManagerOptions {
  bus: EventBus;
  cwd: string;
  defaultProfile: string;
  /** --plugin-dir args shared across all sessions */
  sharedPluginArgs: string[];
  /** Extra env vars shared across all sessions (CLAUDEIO_IDENTITY, etc.) */
  sharedEnv?: Record<string, string>;
}

export interface SessionManager {
  on(event: "data", listener: (data: string) => void): this;
  on(event: "session-created", listener: (session: Session) => void): this;
  on(event: "session-exit", listener: (info: { id: string; code: number }) => void): this;
  on(event: "session-switch", listener: (info: { from: string; to: string }) => void): this;
  on(event: "all-exited", listener: (code: number) => void): this;
  emit(event: "data", data: string): boolean;
  emit(event: "session-created", session: Session): boolean;
  emit(event: "session-exit", info: { id: string; code: number }): boolean;
  emit(event: "session-switch", info: { from: string; to: string }): boolean;
  emit(event: "all-exited", code: number): boolean;
}

export class SessionManager extends EventEmitter {
  readonly sessions = new Map<string, Session>();
  private _activeId = "";
  private readonly bus: EventBus;
  private readonly cwd: string;
  private readonly defaultProfile: string;
  private readonly sharedPluginArgs: string[];
  private readonly sharedEnv: Record<string, string>;

  constructor(options: SessionManagerOptions) {
    super();
    this.bus = options.bus;
    this.cwd = options.cwd;
    this.defaultProfile = options.defaultProfile;
    this.sharedPluginArgs = options.sharedPluginArgs;
    this.sharedEnv = options.sharedEnv ?? {};
  }

  get activeId(): string {
    return this._activeId;
  }

  get active(): Session | undefined {
    return this.sessions.get(this._activeId);
  }

  get pid(): number | undefined {
    return this.active?.pty.pid;
  }

  async create(id: string, opts?: CreateSessionOptions): Promise<Session> {
    if (this.sessions.has(id)) {
      throw new Error(`Session "${id}" already exists`);
    }

    const profileName = opts?.profile ?? this.defaultProfile;
    const resolved = await resolveProfile(profileName, opts?.cleanOverride);

    // Read hook URL/token lazily from bus (set by web-server plugin after bind)
    const hookUrl = this.bus.get("web.url") as string | undefined;
    const hookToken = this.bus.get("web.token") as string | undefined;

    const env: Record<string, string> = {
      ...resolved.env,
      ...this.sharedEnv,
      ...(hookUrl ? { CLAUDIO_HOOK_URL: hookUrl } : {}),
      ...(hookToken ? { CLAUDIO_HOOK_TOKEN: hookToken } : {}),
      CLAUDIO_SESSION_ID: id,
    };

    const isHeadless = opts?.headless ?? resolved.headless ?? false;

    const args = [
      ...resolved.claudeArgs,
      ...this.sharedPluginArgs,
      ...(opts?.claudeArgs ?? []),
    ];

    // Headless mode: bypass permissions + block interactive tools
    if (isHeadless) {
      if (!args.includes("--dangerously-skip-permissions")) {
        args.push("--dangerously-skip-permissions");
      }
      // Prevent plan mode entry and user questions — both stall headless sessions
      const disallowIdx = args.indexOf("--disallowedTools");
      if (disallowIdx === -1) {
        args.push("--disallowedTools", "EnterPlanMode AskUserQuestion");
      }
    }

    // Inject --mcp-config for Claudio MCP server (resolved values, no env var expansion)
    if (hookUrl && hookToken) {
      const mcpConfig = JSON.stringify({
        mcpServers: {
          claudio: {
            type: "http",
            url: `${hookUrl}/mcp`,
            headers: { Authorization: `Bearer ${hookToken}` },
          },
        },
      });
      args.push("--mcp-config", mcpConfig);
    }

    const sessionCwd = opts?.cwd ?? resolved.cwd ?? this.cwd;

    // Create per-session sandbox AFTER cwd is known
    const configDir = await assembleSessionDir(id, sessionCwd, resolved.stripAuth);
    env.CLAUDE_CONFIG_DIR = configDir;

    const pty = new ClaudeIO({
      args,
      cwd: sessionCwd,
      env,
      clean: resolved.clean,
    });

    const session: Session = {
      id,
      profile: profileName,
      cwd: sessionCwd,
      pty,
      args,
      env,
      state: new Map(),
      scrollback: [],
      headless: isHeadless,
    };

    // Store ralph config for this session's profile
    session.state.set("profile.ralph", resolved.ralph ?? {});

    this.sessions.set(id, session);

    // Wire PTY data — buffer scrollback always, emit only if active
    pty.on("data", (data: string) => {
      const lines = data.split("\n");
      session.scrollback.push(...lines);
      if (session.scrollback.length > 500) {
        session.scrollback.splice(0, session.scrollback.length - 500);
      }

      if (this._activeId === id) {
        this.emit("data", data);
      }
    });

    // Wire PTY exit
    pty.on("exit", async (code: number) => {
      session.exitCode = code;
      log("INFO", "session", `Session "${id}" exited (code=${code}, manualKill=${!!session.manualKill})`);

      // Teardown sandbox on natural exit (not hot-reload kill)
      if (!session.manualKill && env.CLAUDE_CONFIG_DIR) {
        try {
          await teardownSessionDir(id, sessionCwd);
        } catch { /* non-fatal */ }
      }

      this.emit("session-exit", { id, code });

      if (this._activeId === id) {
        const next = this.findNextLive(id);
        if (next) {
          claudioConsole.info(`Session "${id}" exited, switching to "${next}"`);
          this.switch(next);
        } else {
          this.emit("all-exited", code);
        }
      }
    });

    // Activate if requested or if this is the first session
    const shouldActivate = opts?.activate ?? (this.sessions.size === 1);
    if (shouldActivate) {
      if (this._activeId) {
        this.saveBusState(this._activeId);
      }
      this._activeId = id;
      // Load this session's profile.ralph onto the bus
      this.bus.set("profile.ralph", resolved.ralph ?? {});
    }

    // Spawn the PTY
    pty.spawn();

    if (this._activeId === id && pty.pid) {
      this.bus.set("pty.pid", pty.pid);
    }

    log("INFO", "session", `Created "${id}" (profile=${profileName}, cwd=${sessionCwd}, headless=${isHeadless})`);
    this.emit("session-created", session);

    return session;
  }

  switch(targetId: string): void {
    if (targetId === this._activeId) return;

    const target = this.sessions.get(targetId);
    if (!target) throw new Error(`Session "${targetId}" not found`);
    if (target.exitCode !== undefined) throw new Error(`Session "${targetId}" has exited`);

    // Save current session's bus state
    this.saveBusState(this._activeId);

    const previousId = this._activeId;
    this._activeId = targetId;

    // Load target session's bus state
    this.loadBusState(targetId);

    // Update bus with new PID
    if (target.pty.pid) {
      this.bus.set("pty.pid", target.pty.pid);
    }

    // Emit events
    this.emit("session-switch", { from: previousId, to: targetId });
    this.bus.emit("session.switch", { from: previousId, to: targetId });
    this.bus.emit("session");
    this.bus.emit("status");
  }

  kill(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.exitCode === undefined) {
      log("INFO", "session", `Killing session "${id}"`);
      session.manualKill = true;
      session.pty.kill("SIGTERM");
    }
  }

  /** Remove an exited session so its ID can be reused (e.g. for reload). */
  remove(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.exitCode === undefined) {
      throw new Error(`Session "${id}" is still running`);
    }
    this.sessions.delete(id);
  }

  rename(oldId: string, newId: string): void {
    if (!this.sessions.has(oldId)) throw new Error(`Session "${oldId}" not found`);
    if (this.sessions.has(newId)) throw new Error(`Session "${newId}" already exists`);

    const session = this.sessions.get(oldId)!;
    session.id = newId;
    this.sessions.delete(oldId);
    this.sessions.set(newId, session);

    if (this._activeId === oldId) {
      this._activeId = newId;
    }
  }

  list(): SessionInfo[] {
    const result: SessionInfo[] = [];
    for (const [id, session] of this.sessions) {
      result.push({
        id,
        profile: session.profile,
        cwd: session.cwd,
        active: id === this._activeId,
        exited: session.exitCode !== undefined,
        exitCode: session.exitCode,
      });
    }
    return result;
  }

  write(data: string): void {
    this.active?.pty.write(data);
  }

  resize(cols: number, rows: number): void {
    this.active?.pty.resize(cols, rows);
  }

  private saveBusState(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    for (const [key, value] of this.bus.getByPrefix("session.")) {
      session.state.set(key, value);
    }
    const ralph = this.bus.get("status.ralph");
    if (ralph !== undefined) session.state.set("status.ralph", ralph);
    const statusSession = this.bus.get("status.session");
    if (statusSession !== undefined) session.state.set("status.session", statusSession);
    const profileRalph = this.bus.get("profile.ralph");
    if (profileRalph !== undefined) session.state.set("profile.ralph", profileRalph);
  }

  private loadBusState(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    // Clear current session.* keys
    for (const [key] of this.bus.getByPrefix("session.")) {
      this.bus.set(key, undefined);
    }
    this.bus.set("status.ralph", undefined);
    this.bus.set("status.session", undefined);
    this.bus.set("profile.ralph", undefined);

    // Load saved state
    for (const [key, value] of session.state) {
      this.bus.set(key, value);
    }
  }

  private findNextLive(excludeId: string): string | undefined {
    for (const [id, session] of this.sessions) {
      if (id !== excludeId && session.exitCode === undefined) {
        return id;
      }
    }
    return undefined;
  }
}
