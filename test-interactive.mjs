// Interactive smoke test — spawns bash in a real PTY, sends commands,
// reads output, verifies hooks fire on interactive I/O

import { ClaudeIO } from "./dist/pty.js";
import { HookEngine } from "./dist/hooks.js";

const hookEngine = new HookEngine();
const results = { passthrough: false, hookFired: false, injected: false };
let output = "";

// Hook: when we see "STEP1" in output, inject a second command via stdin
hookEngine.add({
  name: "inject-on-step1",
  pattern: /STEP1_COMPLETE/,
  handler: (_match, write) => {
    results.hookFired = true;
    console.log("  ✓ Hook detected STEP1_COMPLETE, injecting STEP2 command...");
    write('echo "STEP2_INJECTED"\n');
  },
  once: true,
});

// Hook: detect the injected command's output
hookEngine.add({
  name: "detect-injection",
  pattern: /STEP2_INJECTED/,
  handler: () => {
    results.injected = true;
    console.log("  ✓ Injected command output detected!");
  },
  once: true,
});

const claude = new ClaudeIO({
  command: "bash",
  args: ["--norc", "--noprofile"],
});

claude.on("data", async (data) => {
  const processed = await hookEngine.process(data, (inject) => {
    claude.write(inject);
  });
  output += processed;
});

claude.on("exit", (code) => {
  console.log("\n--- Results ---");
  console.log(`  Passthrough: ${results.passthrough ? "✓" : "✗"}`);
  console.log(`  Hook fired:  ${results.hookFired ? "✓" : "✗"}`);
  console.log(`  Injection:   ${results.injected ? "✓" : "✗"}`);
  const allPassed = results.passthrough && results.hookFired && results.injected;
  console.log(`\n  ${allPassed ? "✓ ALL PASSED" : "✗ SOME FAILED"}`);
  process.exit(allPassed ? 0 : 1);
});

claude.on("ready", () => {
  console.log("Interactive PTY test\n");

  // Give bash a moment to start, then send commands
  setTimeout(() => {
    console.log("  → Sending STEP1 command...");
    claude.write('echo "STEP1_COMPLETE"\n');
  }, 200);

  // Check passthrough after a moment
  setTimeout(() => {
    results.passthrough = output.includes("STEP1_COMPLETE");
    if (results.passthrough) {
      console.log("  ✓ Output passthrough confirmed");
    }
  }, 600);

  // Exit after giving hooks time to fire
  setTimeout(() => {
    claude.write('exit 0\n');
  }, 1000);
});

claude.spawn();
