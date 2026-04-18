// Test spawning a Claude instance through Claudio with sandbox profile
// Goal: verify clean environment isolation

import { spawn } from "child_process";
import path from "path";
import os from "os";

const claudioBin = path.join(process.cwd(), "dist/cli.js");

console.log("=== Spawning Claude via Claudio (sandbox profile) ===\n");

// Spawn Claudio with sandbox profile and a test prompt
const proc = spawn("node", [
  claudioBin,
  "--profile", "sandbox",
  "--model", "haiku",
  "-p", // non-interactive print mode
  "Report your environment: 1) pwd, 2) first 10 env vars (env | sort | head -10), 3) do you have waggle tool?, 4) what's your working dir?"
], {
  cwd: process.env.HONEYBEE_PATH || path.join(os.homedir(), "projects", "honeybee"),
  stdio: ["pipe", "pipe", "pipe"]
});

let stdout = "";
let stderr = "";

proc.stdout.on("data", (data) => {
  stdout += data.toString();
  process.stdout.write(data);
});

proc.stderr.on("data", (data) => {
  stderr += data.toString();
  process.stderr.write(data);
});

proc.on("exit", (code) => {
  console.log(`\n\n=== Process exited with code: ${code} ===`);
  console.log(`\nStdout length: ${stdout.length} chars`);
  console.log(`Stderr length: ${stderr.length} chars`);

  if (stdout.includes("pwd") || stdout.includes(os.homedir())) {
    console.log("✓ Agent responded with environment info");
  } else {
    console.log("✗ No clear response detected");
  }

  process.exit(code || 0);
});

// Timeout after 60 seconds
setTimeout(() => {
  console.log("\n⏱ Timeout - killing process");
  proc.kill();
  process.exit(1);
}, 60000);
