#!/usr/bin/env node
/**
 * Talk to Claude inside Claudio via the web server API.
 * Uses /api/ask for a clean one-shot conversation,
 * AND injects a prompt into the live session via /api/sessions/:id/input.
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
      headers: {
        'Authorization': `Bearer ${TOKEN}`,
        'Content-Type': 'application/json',
      },
      rejectUnauthorized: false,
    };
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch { resolve(data); }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function main() {
  console.log('=== Talking to Claude via Claudio Web API ===\n');

  // 1. Connect to events WS to watch what happens
  const eventsWs = new WebSocket(`wss://localhost:3001/ws/events?token=${TOKEN}`, {
    rejectUnauthorized: false,
  });

  eventsWs.on('message', (raw) => {
    const event = JSON.parse(raw.toString());
    if (event.type === 'hook') {
      console.log(`  [hook] ${event.event} tool=${event.tool || 'n/a'}`);
    } else if (event.type === 'bus') {
      console.log(`  [bus] ${JSON.stringify(event.changes)}`);
    }
  });

  await new Promise((resolve) => eventsWs.on('open', resolve));
  console.log('Events WS connected.\n');

  // 2. Use /api/ask for a clean one-shot conversation
  console.log('--- Sending message via /api/ask ---\n');

  const prompt = `Hey Claude! I'm talking to you through Claudio's web server API. Claudio is a PTY wrapper that Jocelyn built — it wraps Claude Code in a programmable shell, adds multi-session support, plugin hooks, and now a web server so you can be controlled remotely from a browser. You're running inside a Claudio instance right now! The outer Claude (me) is communicating with you through Claudio's REST API at /api/ask.

Jocelyn and the outer Claude say hi! Can you tell us:
1. What's your current working directory?
2. What model are you running as?
3. How does it feel to be wrapped in a PTY?

Keep your response brief (2-3 sentences).`;

  console.log('Waiting for response (this may take a minute)...\n');

  const result = await apiRequest('POST', '/api/ask', {
    prompt,
    timeout: 120000,
  });

  if (result.response) {
    console.log('=== Claude says ===');
    console.log(result.response);
    console.log('===================\n');
  } else {
    console.log('Error:', JSON.stringify(result));
  }

  // 3. Also send a prompt to the live session (uses \r for Enter key)
  console.log('--- Now injecting into live session (PTY) ---\n');

  const sessionPrompt = 'Hi! The outer Claude says hello through the Claudio web API. What are you working on right now?\r';
  const inputResult = await apiRequest('POST', '/api/sessions/main/input', {
    data: sessionPrompt,
  });
  console.log('Input injected:', inputResult.ok ? 'success' : inputResult.error);

  // 4. Wait for events from the live session interaction
  console.log('\nListening for hook events from live session (20s)...\n');
  await new Promise((r) => setTimeout(r, 20000));

  // 5. Check bus state after interaction
  const busState = await apiRequest('GET', '/api/bus');
  if (Object.keys(busState).length > 0) {
    console.log('--- Bus state ---');
    console.log(JSON.stringify(busState, null, 2));
  }

  eventsWs.close();
  console.log('\nDone!');
  process.exit(0);
}

main().catch(console.error);
