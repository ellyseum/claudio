#!/usr/bin/env node
/**
 * Test the bridge hook pipeline end-to-end:
 *   temp plugin hooks.json → bridge.sh → socat → unix socket → handler → log
 *
 * Verifies every event type fires and gets logged.
 * Uses async exec so bridge socket can process while scripts run.
 */

import { HookBridge, ensureBridgeScript } from "./dist/bridge.js";
import { generateProfilePlugin } from "./dist/plugin-gen.js";
import { execFile } from "node:child_process";
import { readFileSync, truncateSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import os from "node:os";

const LOG_FILE = path.join(os.homedir(), ".claudio", "debug.log");
const EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Notification",
  "Stop",
];

function runScript(scriptPath, args, env) {
  return new Promise((resolve) => {
    execFile(scriptPath, args, { env, timeout: 5000 }, (err, stdout, stderr) => {
      resolve({
        exitCode: err ? (err.code ?? 2) : 0,
        stdout: stdout ?? "",
        stderr: stderr ?? "",
      });
    });
  });
}

async function main() {
  // Clear log
  mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  if (existsSync(LOG_FILE)) truncateSync(LOG_FILE);

  // 1. Start bridge
  const bridge = new HookBridge();
  bridge.setDebug(true);
  await bridge.start();
  console.log(`✓ Bridge listening on ${bridge.socketPath}`);

  // 2. Ensure bridge.sh
  const scriptPath = await ensureBridgeScript();
  console.log(`✓ Bridge script at ${scriptPath}`);

  // 3. Generate temp plugin
  const pluginDir = await generateProfilePlugin("test", scriptPath);
  console.log(`✓ Temp plugin at ${pluginDir}`);

  // Verify hooks.json
  const hooksJson = JSON.parse(
    readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf-8")
  );
  const registeredEvents = Object.keys(hooksJson.hooks);
  console.log(`✓ hooks.json has ${registeredEvents.length} events: ${registeredEvents.join(", ")}`);

  // 4. Fire each event via bridge.sh (async — lets event loop process socket)
  console.log("\nFiring events...\n");

  const env = {
    ...process.env,
    CLAUDIO_SOCKET: bridge.socketPath,
    CLAUDE_HOOK_INPUT: JSON.stringify({ test: true }),
  };

  for (const event of EVENTS) {
    const { exitCode, stdout, stderr } = await runScript(scriptPath, [event], env);
    const out = stdout.trim();
    if (exitCode === 0) {
      console.log(`  ${event.padEnd(20)} → exit 0${out ? ` (output: ${out.slice(0, 50)})` : ""}`);
    } else {
      console.log(`  ${event.padEnd(20)} → exit ${exitCode} stderr: ${stderr.trim().slice(0, 80)}`);
    }
  }

  // PreToolUse with tool name
  const { exitCode, stdout } = await runScript(scriptPath, ["PreToolUse", "Read"], env);
  const out = stdout.trim();
  if (exitCode === 0) {
    console.log(`  ${"PreToolUse+Read".padEnd(20)} → exit 0${out ? ` (output: ${out.slice(0, 50)})` : ""}`);
  } else {
    console.log(`  ${"PreToolUse+Read".padEnd(20)} → exit ${exitCode}`);
  }

  // 5. Small delay for final log writes
  await new Promise((r) => setTimeout(r, 100));

  // 6. Stop bridge
  await bridge.stop();

  // 7. Check log
  console.log("\n--- debug.log ---\n");
  if (existsSync(LOG_FILE)) {
    const log = readFileSync(LOG_FILE, "utf-8").trim();
    console.log(log);

    console.log("\n--- Verification ---\n");
    const missing = EVENTS.filter((e) => !log.includes(`← ${e}`));
    if (missing.length === 0) {
      console.log("✓ All 6 event types fired and logged");
    } else {
      console.log(`✗ Missing events: ${missing.join(", ")}`);
    }

    if (log.includes("tool=Read")) {
      console.log("✓ PreToolUse tool name passed through");
    } else {
      console.log("✗ PreToolUse tool name NOT in log");
    }

    const inCount = (log.match(/← /g) || []).length;
    const outCount = (log.match(/→ /g) || []).length;
    console.log(`✓ ${inCount} requests in, ${outCount} responses out`);
  } else {
    console.log("✗ No debug.log found!");
  }
}

main().catch((err) => {
  console.error("Test failed:", err);
  process.exit(1);
});
