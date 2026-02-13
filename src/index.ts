export { ClaudeIO, type ClaudeIOOptions } from "./pty.js";
export { HookEngine, type Hook, type HookConfig } from "./hooks.js";
export { loadConfig } from "./config.js";
export { assembleMemory } from "./identity.js";
export { resolveProfile, listProfiles, setDefaultProfile, injectBridgeHooks, profileToClaudeArgs, type Profile, type ProfilesConfig } from "./profiles.js";
export { HookBridge, generateBridgeScript, type HookRequest, type HookResponse, type BridgeHandler } from "./bridge.js";
export {
  loadPluginsConfig, savePluginsConfig, resolvePlugins, toPluginDirArgs,
  scanSource, readOfficialPlugins,
  addSource, addExplicitSource, addExplicitPlugin,
  removePlugin, disablePlugin, enablePlugin,
  type PluginsConfig, type PluginSource, type PluginEntry,
  type ResolvedPlugin, type OfficialPlugin,
} from "./plugins.js";
