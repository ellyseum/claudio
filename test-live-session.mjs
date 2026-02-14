#!/usr/bin/env node
/**
 * Test live Claude session communication through Claudio's web API.
 *
 * Connects to the terminal WS to capture output,
 * sends a prompt to the live PTY session,
 * watches for the response in real-time.
 */

import WebSocket from 'ws';
import https from 'node:https';

const BASE = 'https://localhost:3001';
const TOKEN = 'test123';

function apiRequest(method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const options = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      rejectUnauthorized: false,
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(data); } });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// Strip ANSI escape sequences to get clean text
function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')   // CSI sequences
    .replace(/\x1b\][^\x07]*\x07/g, '')        // OSC sequences
    .replace(/\x1b[()][AB012]/g, '')            // Charset selection
    .replace(/\x1b[\x20-\x2F][\x40-\x7E]/g, '') // 2-byte sequences
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '') // Control chars (keep \n \r \t)
    .replace(/\x07/g, '');
}

async function main() {
  console.log('=== Live Session Communication Test ===\n');

  // 1. Check sessions
  const sessions = await apiRequest('GET', '/api/sessions');
  console.log('Sessions:', sessions.map(s => `${s.id} (active=${s.active}, exited=${s.exited})`).join(', '));

  if (sessions[0]?.exited) {
    console.log('Session has exited! Cannot communicate.');
    process.exit(1);
  }

  // 2. Connect to terminal WS for "main" session
  const termWs = new WebSocket(`wss://localhost:3001/ws/terminal/main?token=${TOKEN}`, {
    rejectUnauthorized: false,
  });

  let outputBuffer = '';
  let collecting = false;

  termWs.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'output' && collecting) {
      const clean = stripAnsi(msg.data);
      outputBuffer += clean;
      // Print raw chunks as they arrive so we can see progress
      if (clean.trim()) {
        process.stdout.write(clean);
      }
    }
    if (msg.type === 'scrollback') {
      console.log(`[scrollback received: ${msg.data.length} chars]\n`);
    }
  });

  // 3. Also connect to events WS
  const eventsWs = new WebSocket(`wss://localhost:3001/ws/events?token=${TOKEN}`, {
    rejectUnauthorized: false,
  });
  eventsWs.on('message', (raw) => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'hook') {
      console.log(`\n  >> [HOOK] ${event.event} tool=${event.tool || 'n/a'}`);
    }
  });

  await Promise.all([
    new Promise(r => termWs.on('open', r)),
    new Promise(r => eventsWs.on('open', r)),
  ]);
  console.log('Connected to terminal WS + events WS\n');

  // Wait for scrollback to arrive
  await new Promise(r => setTimeout(r, 2000));

  // 4. Clear any existing input first (Ctrl+U clears line in most terminals)
  await apiRequest('POST', '/api/sessions/main/input', { data: '\x15' }); // Ctrl+U
  await new Promise(r => setTimeout(r, 500));

  // 5. Send prompt and submit
  console.log('--- Sending prompt to live session ---\n');
  collecting = true;

  const prompt = 'Say hello! The outer Claude is listening through Claudio web API.';

  // Type the prompt character by character? No — just paste it all at once, then \r to submit
  await apiRequest('POST', '/api/sessions/main/input', { data: prompt });
  await new Promise(r => setTimeout(r, 300));

  // Submit with carriage return
  await apiRequest('POST', '/api/sessions/main/input', { data: '\r' });

  console.log('[prompt submitted, waiting for response...]\n');

  // 6. Wait for Claude to respond (up to 60s)
  await new Promise(r => setTimeout(r, 60000));

  collecting = false;
  console.log('\n\n--- Output captured ---');
  console.log(`Total output chars: ${outputBuffer.length}`);

  termWs.close();
  eventsWs.close();
  process.exit(0);
}

main().catch(console.error);
