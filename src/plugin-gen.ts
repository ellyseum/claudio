import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const CLAUDIO_HOME = path.join(os.homedir(), ".claudio");

/**
 * All hook events Claudio listens for via its temp plugin.
 */
const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "Stop",
];

/**
 * Generate a temporary Claude plugin for a Claudio profile.
 *
 * Creates two files at ~/.claudio/profiles/{name}/plugin/:
 * 1. .claude-plugin/plugin.json — plugin marker (name, description, version)
 * 2. hooks/hooks.json — routes all 6 lifecycle events through bridge.js
 *
 * MCP server config is NOT in plugin files — it's passed via --mcp-config
 * CLI arg in session.ts with resolved values (no env var expansion needed).
 * This is more reliable than .mcp.json at plugin root.
 *
 * IMPORTANT: NEVER put mcpServers in plugin.json — Claude Code hangs on
 * URL-based MCP transport in plugin.json.
 *
 * Returns the plugin directory path.
 */
export async function generateProfilePlugin(
  profileName: string,
  bridgeScriptPath: string,
): Promise<string> {
  const pluginDir = path.join(CLAUDIO_HOME, "profiles", profileName, "plugin");
  const markerDir = path.join(pluginDir, ".claude-plugin");
  const hooksDir = path.join(pluginDir, "hooks");

  await mkdir(markerDir, { recursive: true });
  await mkdir(hooksDir, { recursive: true });

  // Plugin marker — identifies this as a Claude plugin
  await writeFile(
    path.join(markerDir, "plugin.json"),
    JSON.stringify(
      {
        name: `claudio-${profileName}`,
        description: `Claudio bridge hooks for profile "${profileName}"`,
        version: "1.0.0",
      },
      null,
      2,
    ) + "\n",
  );

  // Route all events through bridge.js → claudio HTTP
  // Only PreToolUse/PostToolUse support matchers — other events ignore them
  // and an empty string matcher may prevent content injection (SessionStart).
  const MATCHER_EVENTS = new Set(["PreToolUse", "PostToolUse"]);
  const hooks: Record<string, any[]> = {};
  for (const event of HOOK_EVENTS) {
    const entry: Record<string, any> = {
      hooks: [
        {
          type: "command",
          command: `node ${bridgeScriptPath} ${event}`,
          timeout: 10,
        },
      ],
    };
    if (MATCHER_EVENTS.has(event)) {
      entry.matcher = "";
    }
    hooks[event] = [entry];
  }

  await writeFile(
    path.join(hooksDir, "hooks.json"),
    JSON.stringify({ hooks }, null, 2) + "\n",
  );

  return pluginDir;
}
