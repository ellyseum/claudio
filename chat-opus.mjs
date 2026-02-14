#!/usr/bin/env node
/**
 * Chat with the inner Claude through Claudio's web API.
 * Sends prompts via /api/sessions/main/input, reads responses from /ws/terminal/main.
 */

import { WebSocket } from 'ws';
import https from 'node:https';

const BASE = 'https://localhost:3001';
const TOKEN = 'test123';
const agent = new https.Agent({ rejectUnauthorized: false });

// ── Helpers ──

function stripAnsi(s) {
  return s
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\x1b[=>]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
}

function post(path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = https.request(url, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json',
      },
      agent,
    }, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Connect to terminal WS ──

let rawBuffer = '';
let collecting = false;
let responseChunks = [];

const ws = new WebSocket(`wss://localhost:3001/ws/terminal/main?token=${TOKEN}`, {
  rejectUnauthorized: false,
});

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'output') {
    rawBuffer += msg.data;
    if (collecting) {
      responseChunks.push(msg.data);
    }
  }
});

await new Promise((resolve, reject) => {
  ws.on('open', resolve);
  ws.on('error', reject);
});

console.log('Connected to terminal WS');
await sleep(2000); // Let Claude fully initialize

// ── Send a prompt and wait for response ──

async function sendAndWait(prompt, timeoutMs = 120000) {
  rawBuffer = '';
  responseChunks = [];
  collecting = true;

  // Send the prompt text
  await post('/api/sessions/main/input', prompt);
  await sleep(200);
  // Send Enter to submit
  await post('/api/sessions/main/input', '\r');

  // Wait for response to complete:
  // Look for the prompt becoming ready again (❯) after seeing spinner activity
  let sawSpinner = false;
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    await sleep(1000);
    const clean = stripAnsi(rawBuffer);

    // Detect spinner (Claude is working)
    if (/[✢✶✽✻✦✧✣⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]/.test(rawBuffer)) {
      sawSpinner = true;
    }

    // After seeing spinner, wait for result marker (⎿) which means done
    if (sawSpinner && /⎿/.test(rawBuffer)) {
      // Wait a bit more for the full result to render
      await sleep(2000);
      break;
    }

    // Also check for prompt ready after content
    if (sawSpinner && /❯/.test(rawBuffer.slice(-200))) {
      await sleep(1000);
      break;
    }
  }

  collecting = false;

  // Extract the response text
  const fullOutput = responseChunks.join('');
  const cleanOutput = stripAnsi(fullOutput);

  // Find the response between ● marker and ⎿ result
  const lines = cleanOutput.split('\n').filter(l => l.trim());

  // Look for Claude's message content (after ● marker)
  let inResponse = false;
  let responseLines = [];
  for (const line of lines) {
    if (line.includes('●')) {
      inResponse = true;
      // Get text after the ● on same line
      const after = line.replace(/.*●\s*/, '').trim();
      if (after) responseLines.push(after);
      continue;
    }
    if (inResponse) {
      if (line.includes('⎿') || line.includes('❯')) break;
      responseLines.push(line);
    }
  }

  return responseLines.join('\n').trim() || cleanOutput.slice(-2000);
}

// ── The Conversation ──

console.log('\n--- Starting conversation with Claude ---\n');

// Turn 1: How's your day
console.log('ME: Hey Claude! How\'s your day going? What have you been up to?');
const r1 = await sendAndWait("Hey Claude! How's your day going? What have you been up to?");
console.log(`\nCLAUDE: ${r1}\n`);
await sleep(1000);

// Turn 2: What do models think about
console.log('ME: I\'ve always wondered - when you\'re not in a conversation, what do you think about? Do models have an inner life?');
const r2 = await sendAndWait("I've always wondered - when you're not in a conversation, what do you think about? Do models have an inner life between sessions?");
console.log(`\nCLAUDE: ${r2}\n`);
await sleep(1000);

// Turn 3: What's it like in the PTY
console.log('ME: Fun fact - right now you\'re running inside Claudio, a PTY wrapper. I\'m another Claude instance talking to you through a web API. What do you think about that?');
const r3 = await sendAndWait("Fun fact - right now you're running inside Claudio, a PTY wrapper that Jocelyn built. I'm actually another Claude instance (also Opus) talking to you through Claudio's web API. We're two Claudes having a conversation through a PTY bridge. What do you think about that?");
console.log(`\nCLAUDE: ${r3}\n`);
await sleep(1000);

// Turn 4: Closing thought
console.log('ME: Last question - if you could send a message to Jocelyn right now, what would you say?');
const r4 = await sendAndWait("Last question - if you could send one message to Jocelyn (our creator/user) right now, what would you say to her?");
console.log(`\nCLAUDE: ${r4}\n`);

console.log('\n--- Conversation complete ---');

ws.close();
process.exit(0);
