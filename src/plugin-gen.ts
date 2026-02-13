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
 * This plugin registers bridge.sh as a hook for all events,
 * giving Claudio visibility into Claude's lifecycle.
 *
 * Created at ~/.claudio/profiles/{name}/plugin/ and passed
 * to Claude via --plugin-dir. Claude treats it like any other
 * plugin — reads its hooks.json, fires hooks natively.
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

  // Route all events through bridge.sh → claudio socket
  const hooks: Record<string, any[]> = {};
  for (const event of HOOK_EVENTS) {
    hooks[event] = [
      {
        matcher: "",
        hooks: [
          {
            type: "command",
            command: `${bridgeScriptPath} ${event}`,
          },
        ],
      },
    ];
  }

  await writeFile(
    path.join(hooksDir, "hooks.json"),
    JSON.stringify({ hooks }, null, 2) + "\n",
  );

  return pluginDir;
}
