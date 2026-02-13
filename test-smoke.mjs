// Quick smoke test — spawn a simple command through claudeio's PTY layer
// to verify passthrough and hook engine work without burning Claude tokens

import { ClaudeIO } from "./dist/pty.js";
import { HookEngine } from "./dist/hooks.js";

const hookEngine = new HookEngine();
let output = "";

hookEngine.add({
  name: "detect-hello",
  pattern: /hello from the other side/,
  handler: (match, write) => {
    console.log("\n✓ Hook fired! Pattern matched in output.");
  },
  once: true,
});

hookEngine.add({
  name: "detect-done",
  pattern: /ALL DONE/,
  handler: (match, write) => {
    console.log("✓ Second hook fired!");
  },
  once: true,
});

const claude = new ClaudeIO({
  command: "bash",
  args: ["-c", 'echo "hello from the other side"; echo "ALL DONE"; exit 0'],
});

claude.on("data", async (data) => {
  const processed = await hookEngine.process(data, (inject) => {
    claude.write(inject);
  });
  output += processed;
  process.stdout.write(processed);
});

claude.on("exit", (code) => {
  console.log(`\nProcess exited with code: ${code}`);
  console.log(`Hooks remaining: ${hookEngine.list().length} (should be 0)`);
  console.log(output.includes("hello") ? "✓ Passthrough works" : "✗ Passthrough failed");
  process.exit(code);
});

claude.spawn();
