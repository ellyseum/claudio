// Core PTY + hooks + bridge + console + sessions
export { ClaudeIO, type ClaudeIOOptions } from "./pty.js";
export { SessionManager, type Session, type SessionInfo, type CreateSessionOptions, type SessionManagerOptions } from "./session.js";
export { HookEngine, type Hook, type HookConfig } from "./hooks.js";
export { loadConfig } from "./config.js";
export { assembleMemory } from "./identity.js";
export { console, setConsoleOptions } from "./console.js";
export { resolveProfile, listProfiles, setDefaultProfile, injectBridgeHooks, assembleSessionDir, teardownSessionDir, profileToClaudeArgs, type Profile, type ProfilesConfig, type ResolvedProfile } from "./profiles.js";
export { HookRouter, generateBridgeScript, ensureBridgeScript, BRIDGE_SCRIPT_PATH, type HookRequest, type HookResponse, type BridgeHandler } from "./bridge.js";
export {
  loadPluginsConfig, savePluginsConfig, resolvePlugins, toPluginDirArgs,
  scanSource, readOfficialPlugins,
  addSource, addExplicitSource, addExplicitPlugin,
  removePlugin, disablePlugin, enablePlugin,
  type PluginsConfig, type PluginSource, type PluginEntry,
  type ResolvedPlugin, type OfficialPlugin,
} from "./plugins.js";
export { generateProfilePlugin } from "./plugin-gen.js";

// Ralph + Status (library classes — used by builtin plugins)
export { RalphLoop, type RalphConfig } from "./ralph.js";
export { writeStatusOverlay, showToast, type StatusInfo, type ToastEvent } from "./tmux.js";

// Plugin system
export type { ClaudioPlugin, PluginContext, SubcommandDef, FlagDef, KeybindingDef, PluginOrder, BridgeHandler as PluginBridgeHandler } from "./plugin-api.js";
export { type EventBus, createEventBus } from "./event-bus.js";
export { discoverBuiltins, sortPlugins, parsePluginFlags, buildClaimedFlags, composeHelp } from "./plugin-loader.js";
