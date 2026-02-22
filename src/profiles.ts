import { readFile, writeFile as fsWriteFile, mkdir, symlink, readdir, copyFile, unlink, rm } from "node:fs/promises";
import { existsSync, readFileSync, lstatSync } from "node:fs";
import path from "node:path";
import os from "node:os";

/** Minimum env vars needed for a functional shell + Claude session */
const CLEAN_DEFAULTS = ["PATH", "HOME", "TERM", "SHELL", "USER", "LANG", "LC_ALL"];

export interface Profile {
  /** Path to env file to source (supports ~ for home dir) */
  envFile?: string;
  /** Inline env vars to set */
  env?: Record<string, string>;
  /** If true, start with minimal env instead of inheriting process.env */
  clean?: boolean;
  /** Extra env var names to pass through in clean mode (on top of CLEAN_DEFAULTS) */
  passthrough?: string[];
  /** If true, strip login credentials from the Claude config dir (default: true when envFile is set) */
  noLogin?: boolean;

  // Claude CLI args as JSON keys
  /** Model to use (e.g. "opus", "sonnet", "haiku") */
  model?: string;
  /** Skip permission prompts */
  skipPermissions?: boolean;
  /** Enable verbose output */
  verbose?: boolean;
  /** Continue most recent conversation */
  continue?: boolean;
  /** Resume a specific session by ID */
  resume?: string;
  /** Additional raw args to pass to claude */
  args?: string[];
  /** Claudio plugin flags to set as defaults (e.g. ["--discord", "--audit"]) */
  pluginFlags?: string[];
  /** Working directory for sessions using this profile */
  cwd?: string;
  /** Headless mode: bypass permissions, block EnterPlanMode + AskUserQuestion, auto-approve blocks */
  headless?: boolean;

  // Ralph loop defaults (CLI flags override these)
  ralph?: {
    /** Auto-enable ralph for this profile */
    enabled?: boolean;
    /** Default continuation message */
    continueMsg?: string;
    /** Idle timeout in seconds */
    idleTimeout?: number;
    /** Max iterations */
    maxIterations?: number;
    /** Use Tab+Enter instead of text */
    useTab?: boolean;
    /** Watch directory for file changes */
    watchDir?: string;
    /** Stale cycles before quitting */
    staleLimit?: number;
  };
}

/** Map profile JSON keys to claude CLI flags */
export function profileToClaudeArgs(profile: Profile): string[] {
  const args: string[] = [];
  if (profile.model) args.push("--model", profile.model);
  if (profile.skipPermissions) args.push("--dangerously-skip-permissions");
  if (profile.verbose) args.push("--verbose");
  if (profile.continue) args.push("--continue");
  if (profile.resume) args.push("--resume", profile.resume);
  if (profile.args) args.push(...profile.args);
  return args;
}

export interface ProfilesConfig {
  default?: string;
  [name: string]: Profile | string | undefined;
}

const CLAUDIO_HOME = path.join(os.homedir(), ".claudio");
const CONFIG_FILE = path.join(CLAUDIO_HOME, "profiles.json");

const DEFAULT_PROFILES: ProfilesConfig = {
  user: {},
  api: { envFile: "~/.secrets/anthropic.env" },
};

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

/** Parse a KEY=VALUE env file. Ignores comments, blank lines, and export prefixes. */
function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    // Strip optional "export " prefix
    const stripped = trimmed.startsWith("export ") ? trimmed.slice(7) : trimmed;
    const eq = stripped.indexOf("=");
    if (eq === -1) continue;
    const key = stripped.slice(0, eq).trim();
    let value = stripped.slice(eq + 1).trim();
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

/** Load profiles config, creating default if it doesn't exist. */
export async function loadProfilesConfig(): Promise<ProfilesConfig> {
  if (existsSync(CONFIG_FILE)) {
    const raw = await readFile(CONFIG_FILE, "utf-8");
    return JSON.parse(raw) as ProfilesConfig;
  }
  // Create default config
  await mkdir(CLAUDIO_HOME, { recursive: true });
  const content = JSON.stringify(DEFAULT_PROFILES, null, 2) + "\n";
  const { writeFile } = await import("node:fs/promises");
  await writeFile(CONFIG_FILE, content);
  return DEFAULT_PROFILES;
}

export interface ResolvedProfile {
  /** Env vars to pass to the spawned process */
  env: Record<string, string>;
  /** Whether to use clean mode (minimal base env) */
  clean: boolean;
  /** Claude CLI args derived from profile settings */
  claudeArgs: string[];
  /** Working directory from profile (overridden by per-session cwd) */
  cwd?: string;
  /** Ralph loop defaults from profile (CLI flags override) */
  ralph: Profile["ralph"];
  /** Whether to strip auth credentials from sandbox (true when envFile/noLogin set) */
  stripAuth: boolean;
  /** Headless mode from profile config */
  headless: boolean;
}

/** Resolve a profile name (or the default) to env vars for the spawned process. */
export async function resolveProfile(name?: string, cleanOverride?: boolean): Promise<ResolvedProfile> {
  const profiles = await loadProfilesConfig();
  const defaultName = typeof profiles.default === "string" ? profiles.default : "user";
  const resolvedName = name ?? defaultName;
  const profile = profiles[resolvedName];
  if (!profile || typeof profile === "string") {
    const available = Object.keys(profiles).filter(k => k !== "default").join(", ");
    throw new Error(`Unknown profile "${resolvedName}". Available: ${available}`);
  }

  const isClean = cleanOverride ?? profile.clean ?? false;

  // In clean mode, start with only whitelisted vars from process.env
  // In normal mode, start empty (process.env gets spread in pty.ts)
  const env: Record<string, string> = {};

  if (isClean) {
    const allowed = new Set([...CLEAN_DEFAULTS, ...(profile.passthrough ?? [])]);
    for (const key of allowed) {
      if (process.env[key]) {
        env[key] = process.env[key]!;
      }
    }
  }

  // Load env file if specified
  if (profile.envFile) {
    const filePath = expandHome(profile.envFile);
    if (!existsSync(filePath)) {
      throw new Error(`Profile "${name}" envFile not found: ${profile.envFile}`);
    }
    const content = await readFile(filePath, "utf-8");
    Object.assign(env, parseEnvFile(content));
  }

  // Merge inline env vars (override file vars)
  if (profile.env) {
    Object.assign(env, profile.env);
  }

  const stripAuth = profile.noLogin ?? !!profile.envFile;
  const cwd = profile.cwd ? expandHome(profile.cwd) : undefined;
  return { env, clean: isClean, claudeArgs: profileToClaudeArgs(profile), cwd, ralph: profile.ralph, stripAuth, headless: profile.headless ?? false };
}

/**
 * Assemble a per-session Claude config sandbox at ~/.claude/.claudio/<sessionId>/.
 *
 * Each session gets an isolated directory so JONSLs never commingle across
 * sessions sharing the same CWD. The sandbox symlinks most of ~/.claude/ (zero
 * size), copies settings.json (for hook injection), and creates an empty
 * projects/<slug>/ dir. Memory follows the brain surgery chain automatically.
 *
 * On hot-reload, the same sandbox is reused (isNew = false) — only settings.json
 * is refreshed. The JSONL stays in place for deterministic resume.
 */
export async function assembleSessionDir(
  sessionId: string, cwd: string, stripAuth: boolean,
): Promise<string> {
  const claudeDir = path.join(os.homedir(), ".claude");
  const sessionDir = path.join(claudeDir, ".claudio", sessionId);
  const isNew = !existsSync(sessionDir);

  await mkdir(sessionDir, { recursive: true });

  if (isNew) {
    // Symlink everything from ~/.claude/ except special entries
    const skip = new Set(["projects", ".claudio", "settings.json", ".credentials.json", ".claude.json"]);
    const entries = await readdir(claudeDir);
    for (const entry of entries) {
      if (skip.has(entry)) continue;
      const target = path.join(claudeDir, entry);
      const link = path.join(sessionDir, entry);
      if (!existsSync(link)) await symlink(target, link);
    }

    // Create projects/<slug>/ structure (empty — no JONSLs)
    const slug = cwd.replace(/\//g, "-");
    const projDir = path.join(sessionDir, "projects", slug);
    await mkdir(projDir, { recursive: true });

    // Symlink memory/ to global (follows brain surgery chain automatically)
    const globalMemory = path.join(claudeDir, "projects", slug, "memory");
    if (existsSync(globalMemory)) {
      await symlink(globalMemory, path.join(projDir, "memory"));
    }

    // Copy .credentials.json if not stripping auth
    if (!stripAuth) {
      const credSrc = path.join(claudeDir, ".credentials.json");
      if (existsSync(credSrc)) await copyFile(credSrc, path.join(sessionDir, ".credentials.json"));
    }
  }

  // Always re-copy settings.json (picks up global changes, allows per-session hook injection)
  const settingsSrc = path.join(claudeDir, "settings.json");
  const settingsDst = path.join(sessionDir, "settings.json");
  if (existsSync(settingsSrc)) {
    if (existsSync(settingsDst)) await unlink(settingsDst);
    await copyFile(settingsSrc, settingsDst);
  }

  // Seed .claude.json (onboarding + theme)
  const stateFile = path.join(sessionDir, ".claude.json");
  if (!existsSync(stateFile)) {
    await fsWriteFile(stateFile, JSON.stringify({
      hasCompletedOnboarding: true, theme: "dark",
    }, null, 2));
  }

  return sessionDir;
}

/**
 * Tear down a per-session sandbox. Copies JONSLs back to the global
 * ~/.claude/projects/<slug>/ dir (good steward), then deletes the sandbox.
 */
export async function teardownSessionDir(sessionId: string, cwd: string): Promise<void> {
  const claudeDir = path.join(os.homedir(), ".claude");
  const sessionDir = path.join(claudeDir, ".claudio", sessionId);
  if (!existsSync(sessionDir)) return;

  // Copy JONSLs back to global (good steward)
  const slug = cwd.replace(/\//g, "-");
  const sandboxProj = path.join(sessionDir, "projects", slug);
  const globalProj = path.join(claudeDir, "projects", slug);
  await mkdir(globalProj, { recursive: true });

  if (existsSync(sandboxProj)) {
    for (const f of await readdir(sandboxProj)) {
      if (!f.endsWith(".jsonl")) continue;
      const src = path.join(sandboxProj, f);
      if (lstatSync(src).isSymbolicLink()) continue;
      await copyFile(src, path.join(globalProj, f));
    }
  }

  // rm -rf sandbox
  await rm(sessionDir, { recursive: true, force: true });
}

/** Hook events claudio registers for in Claude's hook system */
const CLAUDIO_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "Stop",
];

/**
 * Inject claudio bridge hooks into a settings.json file.
 * When settingsDir is provided, writes to that directory's settings.json (sandbox).
 * Falls back to ~/.claude/settings.json if no settingsDir given.
 * Uses the stable bridge script path — server discovery happens via $CLAUDIO_HOOK_URL env var.
 * When claudio isn't running, bridge.js exits 0 silently (no URL = allow).
 */
export async function injectBridgeHooks(bridgeScriptPath: string, settingsDir?: string): Promise<void> {
  const settingsPath = settingsDir
    ? path.join(settingsDir, "settings.json")
    : path.join(os.homedir(), ".claude", "settings.json");
  if (!existsSync(settingsPath)) return;

  const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));
  if (!settings.hooks) settings.hooks = {};

  for (const event of CLAUDIO_HOOK_EVENTS) {
    if (!settings.hooks[event]) settings.hooks[event] = [];

    // Check if stable bridge hook is already present (idempotent)
    const hasHook = settings.hooks[event].some(
      (h: any) => h.hooks?.some((hh: any) => hh.command === `${bridgeScriptPath} ${event}`)
    );
    if (hasHook) continue;

    // Strip any old-style PID-specific claudio hooks before adding stable one
    settings.hooks[event] = settings.hooks[event].filter(
      (h: any) => !h.hooks?.some((hh: any) => hh.command?.includes("claudio-hook"))
    );

    settings.hooks[event].push({
      matcher: "",
      hooks: [{
        type: "command",
        command: `${bridgeScriptPath} ${event}`,
      }],
    });
  }

  await fsWriteFile(settingsPath, JSON.stringify(settings, null, 2));
}

/** List available profile names and which is default. */
export async function listProfiles(): Promise<{ profiles: string[]; default: string }> {
  const config = await loadProfilesConfig();
  const defaultName = typeof config.default === "string" ? config.default : "user";
  const profiles = Object.keys(config).filter(k => k !== "default" && typeof config[k] !== "string");
  return { profiles, default: defaultName };
}

/** Set the default profile name. */
export async function setDefaultProfile(name: string): Promise<void> {
  const config = await loadProfilesConfig();
  if (!config[name] || typeof config[name] === "string") {
    const available = Object.keys(config).filter(k => k !== "default" && typeof config[k] !== "string").join(", ");
    throw new Error(`Unknown profile "${name}". Available: ${available}`);
  }
  config.default = name;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(CONFIG_FILE, JSON.stringify(config, null, 2) + "\n");
}
