/**
 * ngrok tunnel lifecycle manager.
 *
 * Starts ngrok, polls its local API for the public HTTPS URL,
 * and restarts on disconnect. Exposes the tunnel URL for TwiML.
 */

import { spawn, type ChildProcess } from "node:child_process";

const NGROK_API = "http://127.0.0.1:4040/api/tunnels";
const POLL_INTERVAL_MS = 500;
const MAX_POLL_ATTEMPTS = 30; // 15 seconds max wait

export class NgrokTunnel {
  private process: ChildProcess | null = null;
  private _url: string | null = null;
  private targetPort: number;
  private domain: string | null;

  constructor(targetPort: number, domain?: string) {
    this.targetPort = targetPort;
    this.domain = domain ?? null;
  }

  /** Current public HTTPS URL, or null if not connected */
  get url(): string | null {
    return this._url;
  }

  /** Start the ngrok tunnel. Resolves with the public URL. */
  async start(): Promise<string> {
    // Check if ngrok is already running with a tunnel
    const existing = await this.pollForUrl(3);
    if (existing) {
      this._url = existing;
      return existing;
    }

    // Spawn ngrok (use custom domain if provided — bypasses free-tier interstitial)
    const args = ["http", String(this.targetPort)];
    if (this.domain) args.push("--url", this.domain);
    this.process = spawn("ngrok", args, {
      stdio: "ignore",
      detached: false,
    });

    this.process.on("error", (err) => {
      console.error(`[voice] ngrok error: ${err.message}`);
      this._url = null;
    });

    this.process.on("exit", (code) => {
      if (code !== null && code !== 0) {
        console.error(`[voice] ngrok exited with code ${code}`);
      }
      this._url = null;
      this.process = null;
    });

    // Poll for the URL
    const url = await this.pollForUrl(MAX_POLL_ATTEMPTS);
    if (!url) {
      this.stop();
      throw new Error("ngrok failed to start — no tunnel URL found after polling. Is ngrok installed and authenticated?");
    }

    this._url = url;
    return url;
  }

  /** Stop the tunnel (with force-kill timeout) */
  stop(): void {
    this._url = null;
    if (this.process) {
      const proc = this.process;
      this.process = null;
      proc.kill("SIGTERM");
      // Force kill after 3s if SIGTERM doesn't work
      const killTimer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* already dead */ }
      }, 3000);
      killTimer.unref();
      proc.on("exit", () => clearTimeout(killTimer));
    }
  }

  /** Poll ngrok's local API for the public HTTPS URL */
  private async pollForUrl(maxAttempts: number): Promise<string | null> {
    for (let i = 0; i < maxAttempts; i++) {
      try {
        const resp = await fetch(NGROK_API);
        if (!resp.ok) {
          await sleep(POLL_INTERVAL_MS);
          continue;
        }

        const data = (await resp.json()) as {
          tunnels?: Array<{ public_url?: string; proto?: string }>;
        };

        // Prefer HTTPS tunnel
        const tunnel = data.tunnels?.find((t) => t.proto === "https") ?? data.tunnels?.[0];
        if (tunnel?.public_url) {
          return tunnel.public_url;
        }
      } catch {
        // ngrok API not ready yet
      }

      await sleep(POLL_INTERVAL_MS);
    }

    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
