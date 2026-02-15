/**
 * Daemon client — thin WS client that attaches to an existing Claudio daemon.
 *
 * Bridges local stdin/stdout to the daemon's terminal WS endpoint.
 * The daemon stays alive when the client disconnects (Ctrl+X).
 *
 * This is the "tmux attach" equivalent for Claudio.
 */

import WebSocket from "ws";

export interface ClientOptions {
  /** Daemon web server URL (e.g. "http://localhost:3100") */
  url: string;
  /** Auth token for the daemon */
  token: string;
  /** Session ID to attach to (default: active session from state file) */
  sessionId?: string;
}

/**
 * Connect to an existing Claudio daemon as a thin terminal client.
 * Takes over stdin/stdout until disconnect. Returns exit code.
 */
export async function connectClient(opts: ClientOptions): Promise<number> {
  const { url, token } = opts;

  // If no session ID specified, discover the active session
  let sessionId = opts.sessionId;
  if (!sessionId) {
    try {
      const res = await fetch(`${url}/api/sessions`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        process.stderr.write(`Daemon auth failed (HTTP ${res.status}). Token may have changed.\n`);
        return 1;
      }
      const sessions = (await res.json()) as Array<{ id: string; active: boolean; exited: boolean }>;
      const active = sessions.find(s => s.active && !s.exited);
      if (!active) {
        const live = sessions.find(s => !s.exited);
        if (!live) {
          process.stderr.write("No live sessions on daemon.\n");
          process.stderr.write(`Web UI: ${url}\n`);
          process.stderr.write("Create one: claudio --claudio-attach --claudio-new\n");
          return 1;
        }
        sessionId = live.id;
      } else {
        sessionId = active.id;
      }
    } catch (err: unknown) {
      process.stderr.write(`Cannot reach daemon at ${url}: ${err instanceof Error ? err.message : "unknown error"}\n`);
      return 1;
    }
  }

  const proto = url.startsWith("https") ? "wss:" : "ws:";
  const host = url.replace(/^https?:\/\//, "");
  const wsUrl = `${proto}//${host}/ws/terminal/${encodeURIComponent(sessionId)}?token=${token}`;

  return new Promise<number>((resolve) => {
    const ws = new WebSocket(wsUrl);
    let resolved = false;

    const exit = (code: number) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(code);
    };

    const cleanup = () => {
      if (process.stdin.isTTY) {
        try { process.stdin.setRawMode(false); } catch { /* may already be reset */ }
      }
      process.stdin.pause();
      try { ws.close(); } catch { /* already closed */ }
    };

    ws.on("open", () => {
      process.stderr.write(`Attached to session "${sessionId}" on daemon (Ctrl+X to detach)\n`);

      // Enter raw mode so we get individual keystrokes
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();

      // Send terminal size on connect
      if (process.stdout.columns && process.stdout.rows) {
        ws.send(JSON.stringify({
          type: "resize",
          cols: process.stdout.columns,
          rows: process.stdout.rows,
        }));
      }
    });

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "output" || msg.type === "scrollback") {
          process.stdout.write(msg.data);
        } else if (msg.type === "session-exit") {
          process.stderr.write(`\nSession exited with code ${msg.code}\n`);
          exit(msg.code ?? 0);
        }
      } catch {
        // Ignore malformed messages
      }
    });

    ws.on("close", () => {
      if (!resolved) {
        process.stderr.write("\nDisconnected from daemon\n");
        exit(0);
      }
    });

    ws.on("error", (err) => {
      process.stderr.write(`WS error: ${err.message}\n`);
      exit(1);
    });

    // stdin → WS
    process.stdin.on("data", (data: Buffer) => {
      const str = data.toString();

      // Ctrl+X = detach (exit client, daemon stays alive)
      if (str === "\x18") {
        process.stderr.write("\nDetached from daemon (daemon still running)\n");
        exit(0);
        return;
      }

      // Ctrl+L = blocked in client mode (terminal REPL is daemon-local)
      if (str === "\x0c") {
        // Silently ignore — terminal REPL requires daemon-local keybindings
        return;
      }

      // Forward everything else to the daemon
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data: str }));
      }
    });

    // Resize forwarding
    process.stdout.on("resize", () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: "resize",
          cols: process.stdout.columns || 80,
          rows: process.stdout.rows || 24,
        }));
      }
    });
  });
}
