#!/usr/bin/env node

/**
 * analyze-captures.mjs — Extract TUI patterns from capture JSONL files.
 *
 * Usage:
 *   node scripts/analyze-captures.mjs [capture-dir | capture-file]
 *
 * Reads JSONL capture files from --tui-capture and extracts:
 *   - ANSI escape sequences with frequency counts
 *   - Input→output correlations (what happened after each keypress)
 *   - Unique CSI sequences (for tui-sequences.ts)
 *   - Inverse video patterns (menu selections)
 *   - Notable Unicode glyphs (TUI indicators)
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const target = process.argv[2] || join(homedir(), ".claudio", "captures");

// Collect JSONL files
const files = [];
try {
  if (statSync(target).isDirectory()) {
    for (const f of readdirSync(target)) {
      if (f.endsWith(".jsonl")) files.push(join(target, f));
    }
  } else {
    files.push(target);
  }
} catch (e) {
  console.error(`Cannot read: ${target}`);
  process.exit(1);
}

if (files.length === 0) {
  console.error("No .jsonl capture files found.");
  console.error("Run: claudio --tui-capture");
  process.exit(1);
}

// Parse all entries
const entries = [];
for (const file of files) {
  const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Skip malformed lines
    }
  }
}

const chunks = entries.filter((e) => e.type === "chunk");
const inputs = entries.filter((e) => e.type === "input");

console.log(`\n=== Capture Analysis ===`);
console.log(`Files: ${files.length}`);
console.log(`Total chunks: ${chunks.length}`);
console.log(`Total inputs: ${inputs.length}`);

// Reconstruct raw bytes from hex for each chunk
function hexToBytes(hex) {
  return hex.split(" ").map((b) => parseInt(b, 16));
}

function hexToStr(hex) {
  return String.fromCharCode(...hexToBytes(hex));
}

// ── CSI Sequence Extraction (work on decoded strings) ────────────────

// CSI = ESC [ <params> <final byte 0x40-0x7e>
const csiRe = /\x1b\[([0-9;]*)([@A-Z\[\\\]^_`a-z{|}~])/g;
const csiCounts = new Map();

for (const chunk of chunks) {
  const raw = hexToStr(chunk.hex || "");
  let m;
  while ((m = csiRe.exec(raw)) !== null) {
    const seq = `CSI ${m[1]}${m[2]}`;
    csiCounts.set(seq, (csiCounts.get(seq) || 0) + 1);
  }
}

console.log(`\n--- CSI Sequences (top 30) ---`);
const sortedCsi = [...csiCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 30);
for (const [seq, count] of sortedCsi) {
  // Annotate known sequences
  let note = "";
  if (seq.endsWith("m")) note = " (SGR/color)";
  else if (seq.endsWith("H")) note = " (cursor pos)";
  else if (seq.endsWith("C")) note = " (cursor right)";
  else if (seq.endsWith("A")) note = " (cursor up)";
  else if (seq.endsWith("B")) note = " (cursor down)";
  else if (seq.endsWith("K")) note = " (erase line)";
  else if (seq.endsWith("J")) note = " (erase display)";
  else if (seq.endsWith("h") || seq.endsWith("l")) note = " (mode set/reset)";
  console.log(`  ${count.toString().padStart(5)}x  ${seq}${note}`);
}

// ── SGR (Select Graphic Rendition) breakdown ─────────────────────────

const sgrCounts = new Map();
const sgrRe = /\x1b\[([\d;]*)m/g;

for (const chunk of chunks) {
  const raw = hexToStr(chunk.hex || "");
  let m;
  while ((m = sgrRe.exec(raw)) !== null) {
    const code = m[1] || "0";
    sgrCounts.set(code, (sgrCounts.get(code) || 0) + 1);
  }
}

console.log(`\n--- SGR Codes (styling, top 20) ---`);
const sgrNames = {
  "0": "reset", "1": "bold", "2": "dim", "7": "inverse", "22": "no-bold/dim",
  "27": "no-inverse", "39": "default-fg", "49": "default-bg",
};
const sortedSgr = [...sgrCounts.entries()]
  .sort((a, b) => b[1] - a[1])
  .slice(0, 20);
for (const [code, count] of sortedSgr) {
  const name = sgrNames[code] || (code.startsWith("38;5;") ? `fg-${code.slice(5)}` : code.startsWith("48;5;") ? `bg-${code.slice(5)}` : "");
  console.log(`  ${count.toString().padStart(5)}x  SGR ${code.padEnd(15)} ${name}`);
}

// ── Inverse video patterns (selection indicators) ────────────────────

console.log(`\n--- Inverse Video Text (selections/highlights) ---`);
const inverseRe = /\x1b\[7m([\s\S]*?)\x1b\[(?:27m|0m)/g;

for (const chunk of chunks) {
  const raw = hexToStr(chunk.hex || "");
  let m;
  while ((m = inverseRe.exec(raw)) !== null) {
    const text = m[1].replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim();
    if (text.length > 0) {
      console.log(`  "${text}"  (chunk ${chunk.i}, ${new Date(chunk.ts).toISOString().slice(11, 23)})`);
    }
  }
}

// ── Notable Unicode glyphs ───────────────────────────────────────────

console.log(`\n--- Unicode Glyphs Found ---`);
const glyphCounts = new Map();
// Match anything outside basic ASCII that's a notable TUI indicator
const glyphRe = /[\u2500-\u27FF\u2800-\u28FF\u23B0-\u23FF\u25A0-\u25FF\u2700-\u27BF❯]/gu;

for (const chunk of chunks) {
  const printable = chunk.printable || "";
  // Also check decoded hex
  const raw = hexToStr(chunk.hex || "");
  const combined = raw + printable;
  let m;
  while ((m = glyphRe.exec(combined)) !== null) {
    const g = m[0];
    const cp = g.codePointAt(0).toString(16).toUpperCase();
    const key = `${g} (U+${cp})`;
    glyphCounts.set(key, (glyphCounts.get(key) || 0) + 1);
  }
}

const sortedGlyphs = [...glyphCounts.entries()]
  .sort((a, b) => b[1] - a[1]);
for (const [glyph, count] of sortedGlyphs) {
  console.log(`  ${count.toString().padStart(5)}x  ${glyph}`);
}

// ── DEC Private Modes ────────────────────────────────────────────────

console.log(`\n--- DEC Private Modes (set/reset) ---`);
const decModes = new Map();
const decRe = /\x1b\[\?(\d+)([hl])/g;
const decNames = {
  "25": "cursor visible",
  "1004": "focus events",
  "2004": "bracketed paste",
  "2026": "synchronized output",
};

for (const chunk of chunks) {
  const raw = hexToStr(chunk.hex || "");
  let m;
  while ((m = decRe.exec(raw)) !== null) {
    const mode = m[1];
    const action = m[2] === "h" ? "SET" : "RESET";
    const key = `${action} ?${mode}`;
    decModes.set(key, (decModes.get(key) || 0) + 1);
  }
}

for (const [mode, count] of [...decModes.entries()].sort((a, b) => b[1] - a[1])) {
  const num = mode.match(/\?(\d+)/)?.[1] || "";
  const name = decNames[num] || "";
  console.log(`  ${count.toString().padStart(5)}x  ${mode.padEnd(15)} ${name}`);
}

// ── OSC sequences ────────────────────────────────────────────────────

console.log(`\n--- OSC Sequences (window title, etc.) ---`);
const oscRe = /\x1b\]([\s\S]*?)\x07/g;

for (const chunk of chunks) {
  const raw = hexToStr(chunk.hex || "");
  let m;
  while ((m = oscRe.exec(raw)) !== null) {
    const content = m[1].replace(/[\x00-\x1f]/g, "");
    if (content.length > 0) {
      console.log(`  OSC: "${content}"  (chunk ${chunk.i})`);
    }
  }
}

// ── Input→Output correlation ─────────────────────────────────────────

if (inputs.length > 0) {
  console.log(`\n--- Input→Output Correlations ---`);
  for (const input of inputs.slice(0, 20)) {
    const nextChunks = chunks.filter(
      (c) => c.ts >= input.ts && c.ts <= input.ts + 500
    );
    const response = nextChunks.map((c) => c.printable).join("");
    if (response) {
      console.log(`  Input: ${input.printable}`);
      console.log(`  Response: ${response.slice(0, 120)}`);
      console.log();
    }
  }
} else {
  console.log(`\n--- No input events captured (use interactive mode) ---`);
}

// ── Bus state transitions ────────────────────────────────────────────

const stateChanges = [];
let prevState = null;
for (const chunk of chunks) {
  const busState = chunk.busState;
  if (!busState) continue;
  const key = JSON.stringify(busState);
  if (key !== prevState) {
    stateChanges.push({ ts: chunk.ts, i: chunk.i, state: busState });
    prevState = key;
  }
}

console.log(`\n--- Bus State Changes: ${stateChanges.length} transitions ---`);
for (const change of stateChanges.slice(0, 10)) {
  const entries = Object.entries(change.state).filter(
    ([k]) => !k.startsWith("sessions.")
  );
  if (entries.length > 0) {
    console.log(`  [chunk ${change.i}, ${new Date(change.ts).toISOString().slice(11, 23)}]`);
    for (const [k, v] of entries) {
      console.log(`    ${k}: ${JSON.stringify(v)}`);
    }
  } else {
    console.log(`  [chunk ${change.i}] (empty bus state)`);
  }
}

// ── Timeline summary ─────────────────────────────────────────────────

console.log(`\n--- Timeline (all events) ---`);
const all = entries.filter(e => e.type === "chunk" || e.type === "input");
const t0 = all[0]?.ts || 0;
for (const e of all) {
  const dt = ((e.ts - t0) / 1000).toFixed(2);
  const dir = e.type === "input" ? "→ IN " : "← OUT";
  const preview = (e.printable || "").slice(0, 80);
  console.log(`  +${dt.padStart(7)}s  ${dir}  [${e.len}B]  ${preview}`);
}

console.log(`\n=== Done ===\n`);
