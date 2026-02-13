import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";

// ─── Types ──────────────────────────────────────────────────────────

export interface PluginSource {
  type: "directory";
  path: string;
  label?: string;
}

export interface PluginEntry {
  type: "path";
  path: string;
  label?: string;
}

export interface PluginsConfig {
  sources: PluginSource[];
  plugins: PluginEntry[];
  disabled: string[];
}

export interface ResolvedPlugin {
  name: string;
  path: string;
  origin: "official" | "source" | "individual" | "cli";
  sourceLabel?: string;
  disabled: boolean;
}

export interface OfficialPlugin {
  name: string;
  installPath: string;
  version: string;
}

// ─── Constants ──────────────────────────────────────────────────────

const CLAUDIO_HOME = path.join(os.homedir(), ".claudio");
const PLUGINS_FILE = path.join(CLAUDIO_HOME, "plugins.json");
const OFFICIAL_PLUGINS_FILE = path.join(
  os.homedir(), ".claude", "plugins", "installed_plugins.json"
);

const DEFAULT_CONFIG: PluginsConfig = {
  sources: [],
  plugins: [],
  disabled: [],
};

// ─── Utilities ──────────────────────────────────────────────────────

function expandHome(p: string): string {
  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function collapsePath(p: string): string {
  const home = os.homedir();
  return p.startsWith(home + "/") ? "~/" + p.slice(home.length + 1) : p;
}

// ─── Config I/O ─────────────────────────────────────────────────────

export async function loadPluginsConfig(): Promise<PluginsConfig> {
  if (!existsSync(PLUGINS_FILE)) return { ...DEFAULT_CONFIG };
  const raw = await readFile(PLUGINS_FILE, "utf-8");
  const parsed = JSON.parse(raw);
  return {
    sources: parsed.sources ?? [],
    plugins: parsed.plugins ?? [],
    disabled: parsed.disabled ?? [],
  };
}

export async function savePluginsConfig(config: PluginsConfig): Promise<void> {
  await mkdir(CLAUDIO_HOME, { recursive: true });
  await writeFile(PLUGINS_FILE, JSON.stringify(config, null, 2) + "\n");
}

// ─── Plugin Discovery ───────────────────────────────────────────────

async function isPluginDir(dirPath: string): Promise<boolean> {
  return existsSync(path.join(dirPath, ".claude-plugin"));
}

async function readPluginName(dirPath: string): Promise<string> {
  const pluginJsonPath = path.join(dirPath, ".claude-plugin", "plugin.json");
  if (!existsSync(pluginJsonPath)) return path.basename(dirPath);
  try {
    const raw = await readFile(pluginJsonPath, "utf-8");
    const parsed = JSON.parse(raw);
    return parsed.name ?? path.basename(dirPath);
  } catch {
    return path.basename(dirPath);
  }
}

export async function scanSource(
  sourcePath: string
): Promise<Array<{ name: string; path: string }>> {
  const abs = expandHome(sourcePath);
  if (!existsSync(abs)) return [];

  try {
    const entries = await readdir(abs, { withFileTypes: true });
    const plugins: Array<{ name: string; path: string }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(abs, entry.name);
      if (await isPluginDir(fullPath)) {
        const name = await readPluginName(fullPath);
        plugins.push({ name, path: fullPath });
      }
    }

    return plugins;
  } catch {
    return [];
  }
}

export async function readOfficialPlugins(): Promise<OfficialPlugin[]> {
  if (!existsSync(OFFICIAL_PLUGINS_FILE)) return [];
  try {
    const raw = await readFile(OFFICIAL_PLUGINS_FILE, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed.version !== 2 || !parsed.plugins) return [];

    const results: OfficialPlugin[] = [];
    for (const [key, installs] of Object.entries(parsed.plugins)) {
      const name = key.split("@")[0];
      const arr = installs as any[];
      if (arr.length > 0) {
        results.push({
          name,
          installPath: arr[0].installPath,
          version: arr[0].version,
        });
      }
    }
    return results;
  } catch {
    return [];
  }
}

// ─── Resolution Pipeline ────────────────────────────────────────────

export async function resolvePlugins(
  cliPluginDirs: string[]
): Promise<{
  active: ResolvedPlugin[];
  disabled: ResolvedPlugin[];
  official: OfficialPlugin[];
  withHooks: Map<string, string>;
}> {
  const config = await loadPluginsConfig();
  const seen = new Map<string, ResolvedPlugin>();
  const disabled: ResolvedPlugin[] = [];

  // 1. CLI --plugin-dir flags (highest priority)
  for (const dir of cliPluginDirs) {
    const abs = path.resolve(dir);
    if (await isPluginDir(abs)) {
      const name = await readPluginName(abs);
      if (!seen.has(name)) {
        seen.set(name, {
          name, path: abs, origin: "cli", disabled: false,
        });
      }
    }
  }

  // 2. Individual plugins from config
  for (const entry of config.plugins) {
    const abs = expandHome(entry.path);
    if (!existsSync(abs)) continue;
    if (await isPluginDir(abs)) {
      const name = await readPluginName(abs);
      if (!seen.has(name)) {
        seen.set(name, {
          name, path: abs, origin: "individual",
          sourceLabel: entry.label, disabled: false,
        });
      }
    }
  }

  // 3. Source directories (in order)
  for (const source of config.sources) {
    const discovered = await scanSource(source.path);
    for (const plugin of discovered) {
      if (!seen.has(plugin.name)) {
        seen.set(plugin.name, {
          name: plugin.name, path: plugin.path, origin: "source",
          sourceLabel: source.label, disabled: false,
        });
      }
    }
  }

  // 4. Apply disabled list
  const active: ResolvedPlugin[] = [];
  for (const [name, plugin] of seen) {
    if (config.disabled.includes(name)) {
      plugin.disabled = true;
      disabled.push(plugin);
    } else {
      active.push(plugin);
    }
  }

  // 5. Official plugins (read-only awareness)
  const official = await readOfficialPlugins();

  // 6. Detect which active plugins have hooks
  const withHooks = new Map<string, string>();
  for (const plugin of active) {
    const hooksPath = path.join(plugin.path, "hooks", "hooks.json");
    if (existsSync(hooksPath)) {
      withHooks.set(plugin.name, plugin.path);
    }
  }

  return { active, disabled, official, withHooks };
}

/** Build --plugin-dir args for Claude from resolved plugins. */
export function toPluginDirArgs(plugins: ResolvedPlugin[]): string[] {
  const args: string[] = [];
  for (const p of plugins) {
    args.push("--plugin-dir", p.path);
  }
  return args;
}

// ─── CLI Subcommand Handlers ────────────────────────────────────────

export async function addSource(
  inputPath: string,
  label?: string
): Promise<{ type: "source" | "plugin"; path: string; label: string }> {
  const abs = path.resolve(expandHome(inputPath));
  const config = await loadPluginsConfig();

  if (await isPluginDir(abs)) {
    const name = await readPluginName(abs);
    const collapsed = collapsePath(abs);

    if (config.plugins.some(p => expandHome(p.path) === abs)) {
      throw new Error(`Plugin already registered: ${collapsed}`);
    }

    config.plugins.push({
      type: "path",
      path: collapsed,
      label: label ?? name,
    });
    await savePluginsConfig(config);
    return { type: "plugin", path: collapsed, label: label ?? name };
  }

  const discovered = await scanSource(abs);
  if (discovered.length > 0) {
    const collapsed = collapsePath(abs);

    if (config.sources.some(s => expandHome(s.path) === abs)) {
      throw new Error(`Source already registered: ${collapsed}`);
    }

    config.sources.push({
      type: "directory",
      path: collapsed,
      label: label ?? path.basename(abs),
    });
    await savePluginsConfig(config);
    return { type: "source", path: collapsed, label: label ?? path.basename(abs) };
  }

  throw new Error(
    `"${inputPath}" is not a plugin directory and contains no plugin subdirectories`
  );
}

export async function addExplicitSource(
  inputPath: string,
  label?: string
): Promise<void> {
  const abs = path.resolve(expandHome(inputPath));
  const config = await loadPluginsConfig();
  const collapsed = collapsePath(abs);

  if (config.sources.some(s => expandHome(s.path) === abs)) {
    throw new Error(`Source already registered: ${collapsed}`);
  }

  config.sources.push({
    type: "directory",
    path: collapsed,
    label: label ?? path.basename(abs),
  });
  await savePluginsConfig(config);
}

export async function addExplicitPlugin(
  inputPath: string,
  label?: string
): Promise<void> {
  const abs = path.resolve(expandHome(inputPath));
  const config = await loadPluginsConfig();
  const collapsed = collapsePath(abs);
  const name = await readPluginName(abs);

  if (config.plugins.some(p => expandHome(p.path) === abs)) {
    throw new Error(`Plugin already registered: ${collapsed}`);
  }

  config.plugins.push({
    type: "path",
    path: collapsed,
    label: label ?? name,
  });
  await savePluginsConfig(config);
}

export async function removePlugin(identifier: string): Promise<string> {
  const config = await loadPluginsConfig();
  const abs = path.resolve(expandHome(identifier));

  const sourceIdx = config.sources.findIndex(
    s => expandHome(s.path) === abs || s.label === identifier
  );
  if (sourceIdx !== -1) {
    const removed = config.sources.splice(sourceIdx, 1)[0];
    await savePluginsConfig(config);
    return `Removed source: ${removed.label ?? removed.path}`;
  }

  const pluginIdx = config.plugins.findIndex(
    p => expandHome(p.path) === abs || p.label === identifier
  );
  if (pluginIdx !== -1) {
    const removed = config.plugins.splice(pluginIdx, 1)[0];
    await savePluginsConfig(config);
    return `Removed plugin: ${removed.label ?? removed.path}`;
  }

  throw new Error(`Not found in registry: "${identifier}"`);
}

export async function disablePlugin(name: string): Promise<void> {
  const config = await loadPluginsConfig();
  if (!config.disabled.includes(name)) {
    config.disabled.push(name);
    await savePluginsConfig(config);
  }
}

export async function enablePlugin(name: string): Promise<void> {
  const config = await loadPluginsConfig();
  config.disabled = config.disabled.filter(n => n !== name);
  await savePluginsConfig(config);
}
