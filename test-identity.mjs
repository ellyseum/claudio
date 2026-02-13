// Test identity-based memory assembly
import { assembleMemory } from "./dist/identity.js";
import { mkdirSync, writeFileSync, readlinkSync, readdirSync, existsSync, rmSync } from "fs";
import path from "path";
import os from "os";

const testDir = path.join(os.tmpdir(), `claudeio-identity-test-${Date.now()}`);

// Set up test memory structure
const mem = path.join(testDir, ".context", "memory");
mkdirSync(path.join(mem, "shared"), { recursive: true });
mkdirSync(path.join(mem, "claude"), { recursive: true });
mkdirSync(path.join(mem, "claudio"), { recursive: true });

// Shared files
writeFileSync(path.join(mem, "MEMORY.md"), "# Shared root memory");
writeFileSync(path.join(mem, "shared", "architecture.md"), "# Architecture");
writeFileSync(path.join(mem, "shared", "conventions.md"), "# Conventions");

// Claude-only files
writeFileSync(path.join(mem, "claude", "debugging.md"), "# Claude's debugging notes");

// Claudio-only files
writeFileSync(path.join(mem, "claudio", "fleet-state.md"), "# Claudio's fleet state");
writeFileSync(path.join(mem, "claudio", "registry.md"), "# Project registry");

// Identity config
writeFileSync(path.join(mem, ".identities.json"), JSON.stringify({
  claude: { sees: ["shared", "claude"] },
  claudio: { sees: ["shared", "claudio", "claude"] }
}, null, 2));

// Test 1: Assemble as claude
console.log("=== Assembling as 'claude' ===");
await assembleMemory("claude", testDir);

const activeDir = path.join(mem, "_active");
const claudeFiles = readdirSync(activeDir).sort();
console.log("  Files visible:", claudeFiles);

const expectClaude = ["MEMORY.md", "claude--debugging.md", "shared--architecture.md", "shared--conventions.md"];
const claudePass = JSON.stringify(claudeFiles) === JSON.stringify(expectClaude.sort());
console.log(`  ${claudePass ? "✓" : "✗"} Claude sees shared + claude, NOT claudio`);

// Test 2: Reassemble as claudio
console.log("\n=== Assembling as 'claudio' ===");
await assembleMemory("claudio", testDir);

const claudioFiles = readdirSync(activeDir).sort();
console.log("  Files visible:", claudioFiles);

const expectClaudio = [
  "MEMORY.md", "claude--debugging.md",
  "claudio--fleet-state.md", "claudio--registry.md",
  "shared--architecture.md", "shared--conventions.md"
];
const claudioPass = JSON.stringify(claudioFiles) === JSON.stringify(expectClaudio.sort());
console.log(`  ${claudioPass ? "✓" : "✗"} Claudio sees shared + claude + claudio (everything)`);

// Verify they're symlinks, not copies
const memoryLink = readlinkSync(path.join(activeDir, "MEMORY.md"));
const isSymlink = memoryLink === path.join(mem, "MEMORY.md");
console.log(`\n  ${isSymlink ? "✓" : "✗"} Files are symlinks, not copies`);

// Cleanup
rmSync(testDir, { recursive: true });

const allPassed = claudePass && claudioPass && isSymlink;
console.log(`\n${allPassed ? "✓ ALL PASSED" : "✗ SOME FAILED"}`);
process.exit(allPassed ? 0 : 1);
