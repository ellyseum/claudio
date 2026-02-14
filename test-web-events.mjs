#!/usr/bin/env node
/**
 * Test cross-Claude communication via Claudio web server events.
 *
 * 1. Connects to /ws/events to listen for structured events
 * 2. Sends a prompt to the "main" session
 * 3. Logs all events received (hook events, bus state, session lifecycle)
 */

import WebSocket from 'ws';
import https from 'node:https';

const BASE = 'https://localhost:3001';
const TOKEN = 'test123';

// ── Helpers ──────────────────────────────────────────────────────────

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

// ── Main ─────────────────────────────────────────────────────────────

async function main() {
  console.log('=== Claudio Cross-Session Event Test ===\n');

  // 1. Check sessions
  const sessions = await apiRequest('GET', '/api/sessions');
  console.log('Sessions:', JSON.stringify(sessions, null, 2));

  // 2. Connect to events WS
  const eventsWs = new WebSocket(`wss://localhost:3001/ws/events?token=${TOKEN}`, {
    rejectUnauthorized: false,
  });

  const events = [];

  eventsWs.on('message', (raw) => {
    const event = JSON.parse(raw.toString());
    events.push(event);

    // Pretty-print events
    if (event.type === 'sessions') {
      console.log(`[event] sessions: ${event.list.map(s => s.id).join(', ')}`);
    } else if (event.type === 'hook') {
      console.log(`[event] HOOK: ${event.event} tool=${event.tool || 'n/a'} session=${event.session}`);
    } else if (event.type === 'bus') {
      console.log(`[event] bus changes:`, JSON.stringify(event.changes));
    } else if (event.type?.startsWith('session.')) {
      console.log(`[event] ${event.type}:`, JSON.stringify(event));
    } else {
      console.log(`[event] ${event.type}:`, JSON.stringify(event));
    }
  });

  await new Promise((resolve) => eventsWs.on('open', resolve));
  console.log('\nConnected to /ws/events\n');

  // 3. Wait a moment for initial state
  await new Promise((r) => setTimeout(r, 2000));

  // 4. Send a prompt to the main session
  console.log('\n--- Sending prompt to "main" session ---\n');
  const prompt = 'Say exactly: "Hello from the other side! I am Claude inside Claudio." Nothing else.\n';

  const inputResult = await apiRequest('POST', '/api/sessions/main/input', { data: prompt });
  console.log('Input result:', inputResult);

  // 5. Listen for events for 30 seconds
  console.log('\n--- Listening for events (30s) ---\n');

  await new Promise((r) => setTimeout(r, 30000));

  // 6. Check bus state
  const busState = await apiRequest('GET', '/api/bus');
  console.log('\n--- Final bus state ---');
  console.log(JSON.stringify(busState, null, 2));

  // 7. Summary
  console.log(`\n--- Summary: ${events.length} events received ---`);
  const hookEvents = events.filter(e => e.type === 'hook');
  console.log(`  Hook events: ${hookEvents.length}`);
  hookEvents.forEach(h => console.log(`    ${h.event}: ${h.tool || 'n/a'}`));

  eventsWs.close();
  process.exit(0);
}

main().catch(console.error);
