import { HookConfig, Hook } from "./hooks.js";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const DEFAULT_CONFIG_NAMES = [
  "claudeio.config.js",
  "claudeio.config.mjs",
  ".claudeio.js",
  ".claudeio.mjs",
];

/**
 * Load hook config from a JS/MJS file.
 *
 * Config file should export a default array of hook definitions:
 *
 * ```js
 * export default [
 *   {
 *     name: "my-hook",
 *     pattern: /some pattern/,
 *     handler: (match, write) => { console.log("matched!"); }
 *   }
 * ]
 * ```
 *
 * Or export a function that returns hooks:
 *
 * ```js
 * export default () => [
 *   { name: "my-hook", pattern: /foo/, handler: (m, w) => {} }
 * ]
 * ```
 */
export async function loadConfig(
  configPath?: string
): Promise<HookConfig> {
  // Explicit path
  if (configPath) {
    return loadFile(path.resolve(configPath));
  }

  // Search for default config files
  const cwd = process.cwd();
  for (const name of DEFAULT_CONFIG_NAMES) {
    const candidate = path.join(cwd, name);
    if (existsSync(candidate)) {
      return loadFile(candidate);
    }
  }

  // No config found — empty hooks
  return { hooks: [] };
}

async function loadFile(filePath: string): Promise<HookConfig> {
  const fileUrl = pathToFileURL(filePath).href;
  const mod = await import(fileUrl);
  const exported = mod.default ?? mod;

  let hooks: Hook[];
  if (typeof exported === "function") {
    hooks = await exported();
  } else if (Array.isArray(exported)) {
    hooks = exported;
  } else if (exported.hooks && Array.isArray(exported.hooks)) {
    hooks = exported.hooks;
  } else {
    throw new Error(
      `Invalid claudeio config at ${filePath}. Export an array of hooks or a function returning hooks.`
    );
  }

  // Validate hooks
  for (const hook of hooks) {
    if (!hook.name || !hook.pattern || !hook.handler) {
      throw new Error(
        `Invalid hook: ${JSON.stringify(hook)}. Each hook needs name, pattern, and handler.`
      );
    }
  }

  return { hooks };
}
