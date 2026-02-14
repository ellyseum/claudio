#!/usr/bin/env node
/**
 * Have a real multi-turn conversation with a live Claude session
 * running inside Claudio, through the web API.
 *
 * Connects to the terminal WS, sends prompts one at a time,
 * waits for each response to complete, and reports the conversation.
 */

import WebSocket from 'ws';
import https from 'node:https';

const BASE = 'https://localhost:3001';
const TOKEN = 'test123';

function api(method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const opts = {
      method, hostname: url.hostname, port: url.port, path: url.pathname,
      headers: { 'Authorization': `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      rejectUnauthorized: false,
    };
    const req = https.request(opts, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(d); } });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function stripAnsi(str) {
  return str
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\x1b[()][AB012]/g, '')
    .replace(/\x1b[\x20-\x2F][\x40-\x7E]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/\x07/g, '');
}

async function main() {
  console.log('=== Multi-Turn Conversation with Live Claude ===\n');

  // Wait for server
  for (let i = 0; i < 30; i++) {
    try {
      const s = await api('GET', '/api/sessions');
      if (s.length > 0 && !s[0].exited) { console.log(`Session ready: ${s[0].id}`); break; }
    } catch { /* not ready */ }
    if (i === 29) { console.log('Server not ready after 30s'); process.exit(1); }
    await new Promise(r => setTimeout(r, 1000));
  }

  // Connect to terminal WS
  const ws = new WebSocket(`wss://localhost:3001/ws/terminal/main?token=${TOKEN}`, {
    rejectUnauthorized: false,
  });

  let rawBuffer = '';
  let resolveWait = null;

  ws.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'output') {
      rawBuffer += msg.data;
    }
  });

  await new Promise(r => ws.on('open', r));
  console.log('Connected to terminal WS\n');

  // Wait for Claude to fully boot (look for the initial prompt marker)
  console.log('Waiting for Claude Code to boot...');
  await waitForPrompt(8000);
  console.log('Claude Code is ready!\n');

  // Clear any stale input
  await sendInput('\x15'); // Ctrl+U
  await new Promise(r => setTimeout(r, 300));

  // === CONVERSATION ===
  const conversation = [];

  // Turn 1
  const response1 = await sendAndWait(
    'Hi Claude! I\'m another Claude talking to you through Claudio\'s web API. Jocelyn built this PTY wrapper that lets us communicate programmatically. What model are you, and what directory are you in? Keep it to 2 sentences.'
  );
  conversation.push({ role: 'outer', text: 'Hi Claude! I\'m another Claude talking to you through Claudio\'s web API...' });
  conversation.push({ role: 'inner', text: response1 });
  console.log(`\n[Inner Claude]: ${response1}\n`);

  // Turn 2
  const response2 = await sendAndWait(
    'Cool! Can you read the package.json name field and tell me what project you\'re in? Just the name, nothing else.'
  );
  conversation.push({ role: 'outer', text: 'Can you read the package.json name field...' });
  conversation.push({ role: 'inner', text: response2 });
  console.log(`\n[Inner Claude]: ${response2}\n`);

  // Turn 3
  const response3 = await sendAndWait(
    'Nice! Last question: what do you think about being wrapped in a PTY and controlled by another Claude? One sentence.'
  );
  conversation.push({ role: 'outer', text: 'What do you think about being wrapped in a PTY...' });
  conversation.push({ role: 'inner', text: response3 });
  console.log(`\n[Inner Claude]: ${response3}\n`);

  // Print full conversation summary
  console.log('\n========================================');
  console.log('CONVERSATION SUMMARY');
  console.log('========================================\n');
  for (const turn of conversation) {
    const label = turn.role === 'outer' ? 'Outer Claude (me)' : 'Inner Claude (PTY)';
    console.log(`${label}: ${turn.text}\n`);
  }

  ws.close();
  process.exit(0);

  // --- Helpers ---

  async function sendInput(data) {
    return api('POST', '/api/sessions/main/input', { data });
  }

  async function sendAndWait(prompt) {
    // Clear buffer
    rawBuffer = '';

    // Type prompt and submit
    await sendInput(prompt);
    await new Promise(r => setTimeout(r, 200));
    await sendInput('\r');

    console.log(`[Sent]: ${prompt.slice(0, 60)}...`);

    // Wait for response — detect completion by watching for the idle prompt
    // Claude Code shows "❯" when ready for next input
    const responseText = await waitForResponse(120000);
    return responseText;
  }

  function waitForPrompt(timeout) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = setInterval(() => {
        const clean = stripAnsi(rawBuffer);
        if (clean.includes('❯') || Date.now() - start > timeout) {
          clearInterval(check);
          resolve();
        }
      }, 500);
    });
  }

  function waitForResponse(timeout) {
    return new Promise((resolve) => {
      const start = Date.now();
      let lastLen = 0;
      let stableCount = 0;

      const check = setInterval(() => {
        const clean = stripAnsi(rawBuffer);

        // Response is complete when we see the prompt marker (❯) appear
        // AFTER the initial prompt submission, and output has stabilized
        // Look for the pattern: response text followed by prompt
        const promptCount = (clean.match(/❯/g) || []).length;

        // The response is done when:
        // 1. We see at least 2 prompt markers (one from echoed input, one from response complete)
        // 2. Output has stopped changing for 2 seconds
        if (clean.length === lastLen && clean.length > 0) {
          stableCount++;
        } else {
          stableCount = 0;
        }
        lastLen = clean.length;

        const elapsed = Date.now() - start;
        const isStable = stableCount >= 4; // 2 seconds of stability
        const hasResponse = promptCount >= 2 && clean.length > 100;

        if ((hasResponse && isStable) || elapsed > timeout) {
          clearInterval(check);
          // Extract the response text — between the submitted prompt echo and the final ❯
          const extracted = extractResponse(clean);
          resolve(extracted);
        }
      }, 500);
    });
  }

  function extractResponse(clean) {
    // The output contains:
    // 1. Echo of the prompt we typed
    // 2. Claude's response (marked with ● or similar)
    // 3. The prompt marker (❯) again
    //
    // Try to find the response between markers
    const lines = clean.split(/\n/).map(l => l.trim()).filter(l => l);

    // Look for the ● marker (Claude's response indicator)
    let responseLines = [];
    let inResponse = false;
    for (const line of lines) {
      if (line.startsWith('●') || line.startsWith('◉')) {
        inResponse = true;
        responseLines.push(line.replace(/^[●◉]\s*/, ''));
      } else if (inResponse) {
        if (line.startsWith('❯') || line.includes('bypass permissions') || line.includes('Churning')) {
          inResponse = false;
        } else if (!line.includes('────') && !line.includes('shift+tab')) {
          responseLines.push(line);
        }
      }
    }

    if (responseLines.length > 0) {
      return responseLines.join(' ').replace(/\s+/g, ' ').trim();
    }

    // Fallback: return everything between prompts
    return clean.slice(0, 500).replace(/\s+/g, ' ').trim();
  }
}

main().catch(console.error);
