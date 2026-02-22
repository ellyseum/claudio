/**
 * Web Server plugin — HTTP/WS terminal UI with MCP and hot reload support.
 *
 * Single plain HTTP server on 127.0.0.1 (loopback only), auto-probed port 3100-3199:
 * - Serves a single-page xterm.js terminal at /
 * - Exposes REST API for session management at /api/*
 * - Hook endpoint for bridge.js at /api/hooks/:event
 * - MCP endpoint at /mcp
 * - Provides per-session terminal WS at /ws/terminal/:id
 * - Pushes structured events via WS at /ws/events
 *
 * Auth: bearer token (auto-generated or --web-token).
 * Disable: --no-web (escape hatch).
 * Remote access: use ngrok or similar tunnel.
 */

import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { randomBytes, timingSafeEqual, scryptSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import type { SessionManager, Session, SessionInfo } from "../session.js";
import type { HookRouter } from "../bridge.js";
import { ClaudioTerminal } from "./terminal.js";
import type { RecipeExecutor } from "../recipes/engine.js";
import type { AuditLogger } from "../audit.js";
import {
  switchModel,
  switchPermissionMode,
  submitPrompt,
  waitForIdle,
  interruptResponse,
  approvePlan,
  rejectPlan,
  approveToolUse,
  rejectToolUse,
} from "../recipes/catalog.js";

// ── Types ────────────────────────────────────────────────────────────

interface TerminalClient {
  ws: WebSocket;
  sessionId: string;
}

interface EventClient {
  ws: WebSocket;
}

interface ClaudioClient {
  ws: WebSocket;
  terminal: ClaudioTerminal;
}

// ── State (module-scoped, set on init) ───────────────────────────────

let server: HttpServer | null = null;
let wssTerminal: WebSocketServer | null = null;
let wssEvents: WebSocketServer | null = null;
let wssClaudio: WebSocketServer | null = null;
let token = "";
let serverUrl = "";
let password = "";
let loginAttempts = new Map<string, { count: number; resetAt: number }>();
let manager: SessionManager | null = null;
let ctx: PluginContext | null = null;
let busCleanup: (() => void) | null = null;

const terminalClients = new Set<TerminalClient>();
const eventClients = new Set<EventClient>();
const claudioClients = new Set<ClaudioClient>();
let stateFilePath: string | null = null;

// ── Auth ─────────────────────────────────────────────────────────────

function checkToken(req: IncomingMessage): boolean {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) return auth.slice(7) === token;
  // Also check query param for WS upgrades
  const url = new URL(req.url ?? "/", "http://localhost");
  return url.searchParams.get("token") === token;
}

// ── Password storage ────────────────────────────────────────────────

const AUTH_FILE = path.join(homedir(), ".claudio", "web-auth.json");

interface StoredAuth {
  salt: string;
  hash: string;
}

function hashPassword(pw: string, salt?: string): StoredAuth {
  const s = salt ?? randomBytes(16).toString("hex");
  const h = scryptSync(pw, s, 32).toString("hex");
  return { salt: s, hash: h };
}

function verifyPassword(attempt: string, stored: StoredAuth): boolean {
  const derived = scryptSync(attempt, stored.salt, 32);
  const expected = Buffer.from(stored.hash, "hex");
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function readStoredAuth(): StoredAuth | null {
  try {
    const raw = readFileSync(AUTH_FILE, "utf-8");
    const data = JSON.parse(raw);
    if (typeof data.salt === "string" && typeof data.hash === "string") return data;
  } catch { /* not found or corrupt */ }
  return null;
}

function writeStoredAuth(auth: StoredAuth): void {
  const dir = path.dirname(AUTH_FILE);
  try { mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
  writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), { mode: 0o600 });
}

function promptPassword(msg: string): Promise<string> {
  if (!process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    // Write prompt directly to stderr, read from stdin in raw mode
    process.stderr.write(msg);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    let buf = "";
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 0x0d || byte === 0x0a) {
          // Enter
          stdin.removeListener("data", onData);
          stdin.setRawMode(wasRaw ?? false);
          stdin.pause();
          process.stderr.write("\n");
          resolve(buf);
          return;
        } else if (byte === 0x03) {
          // Ctrl+C
          stdin.removeListener("data", onData);
          stdin.setRawMode(wasRaw ?? false);
          stdin.pause();
          process.stderr.write("\n");
          resolve("");
          return;
        } else if (byte === 0x7f || byte === 0x08) {
          // Backspace
          if (buf.length > 0) {
            buf = buf.slice(0, -1);
            process.stderr.write("\b \b");
          }
        } else if (byte >= 0x20) {
          buf += String.fromCharCode(byte);
          process.stderr.write("*");
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Resolve the web password — returns the plaintext (for in-memory use only). */
async function resolvePassword(flagValue?: string): Promise<string> {
  // Priority: flag > env > stored > interactive prompt
  if (flagValue) return flagValue;

  const envPw = process.env.CLAUDIO_WEB_PASSWORD;
  if (envPw) return envPw;

  const stored = readStoredAuth();
  if (stored) {
    // We have a stored hash — password will be verified at login time, not here.
    // Return empty to signal "use stored auth" mode.
    return "";
  }

  // First run — prompt for password
  process.stderr.write("\n  First-time web UI setup\n");
  const pw = await promptPassword("  Set web password: ");
  if (!pw) {
    // Non-interactive or empty — auto-generate
    const auto = randomBytes(12).toString("base64url");
    process.stderr.write(`  Auto-generated password: ${auto}\n\n`);
    writeStoredAuth(hashPassword(auto));
    return auto;
  }
  const confirm = await promptPassword("  Confirm password: ");
  if (pw !== confirm) {
    process.stderr.write("  Passwords don't match — auto-generating instead.\n");
    const auto = randomBytes(12).toString("base64url");
    process.stderr.write(`  Auto-generated password: ${auto}\n\n`);
    writeStoredAuth(hashPassword(auto));
    return auto;
  }
  writeStoredAuth(hashPassword(pw));
  process.stderr.write("  Password saved to ~/.claudio/web-auth.json\n\n");
  return pw;
}

// ── Login ───────────────────────────────────────────────────────────

async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
  cors(res);

  // Rate limit: 5 attempts per IP per 60 seconds
  const ip = req.socket.remoteAddress ?? "unknown";
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (entry && now < entry.resetAt && entry.count >= 5) {
    res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
    res.end(JSON.stringify({ error: "Too many attempts. Try again later." }));
    return;
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid request body" });
    return;
  }

  const attempt = typeof body.password === "string" ? body.password : "";
  if (!attempt) {
    json(res, 401, { error: "Invalid password" });
    return;
  }

  // Verify against stored hash or in-memory plaintext
  let valid = false;
  if (password) {
    // Plaintext in memory (from flag/env/first-run prompt) — constant-time compare
    const a = Buffer.from(attempt);
    const b = Buffer.from(password);
    valid = a.length === b.length && timingSafeEqual(a, b);
  } else {
    // Stored hash mode — verify with scrypt
    const stored = readStoredAuth();
    if (stored) valid = verifyPassword(attempt, stored);
  }

  if (!valid) {
    // Track failed attempt
    if (entry && now < entry.resetAt) {
      entry.count++;
    } else {
      loginAttempts.set(ip, { count: 1, resetAt: now + 60000 });
    }
    json(res, 401, { error: "Invalid password" });
    return;
  }

  // Success — clear rate limit for this IP
  loginAttempts.delete(ip);
  json(res, 200, { token });
}

// ── HTTP routing ─────────────────────────────────────────────────────

function cors(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

function json(res: ServerResponse, status: number, data: unknown): void {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 65536) { reject(new Error("Body too large")); req.destroy(); return; }
      body += chunk.toString();
    });
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname;

  // CORS preflight
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); res.end(); return; }

  // Serve HTML at root (no auth required — token is in the URL hash)
  if (pathname === "/" && req.method === "GET") {
    cors(res);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
    });
    res.end(getHtml());
    return;
  }

  // PWA manifest (no auth — browser fetches automatically)
  if (pathname === "/manifest.json" && req.method === "GET") {
    cors(res);
    res.writeHead(200, { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" });
    res.end(JSON.stringify({
      name: "Claudio",
      short_name: "Claudio",
      description: "AI agent session multiplexer",
      start_url: "/",
      display: "standalone",
      background_color: "#0d1117",
      theme_color: "#0d1117",
      icons: [
        { src: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#0d1117"/><text x="256" y="350" text-anchor="middle" font-size="300" fill="#58a6ff" font-family="monospace">C</text></svg>'), sizes: "512x512", type: "image/svg+xml" },
      ],
    }));
    return;
  }

  // Service Worker (no auth — registered from index.html)
  if (pathname === "/sw.js" && req.method === "GET") {
    cors(res);
    res.writeHead(200, { "Content-Type": "application/javascript", "Cache-Control": "no-cache", "Service-Worker-Allowed": "/" });
    res.end(getServiceWorker());
    return;
  }

  // Vite-built static assets (content-hashed — immutable cache)
  if (pathname.startsWith("/assets/") && req.method === "GET") {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const webDir = path.resolve(__dirname, "../web");
    const filePath = path.join(webDir, pathname);
    // Path traversal guard
    if (!filePath.startsWith(webDir)) { json(res, 403, { error: "Forbidden" }); return; }
    try {
      const data = readFileSync(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const types: Record<string, string> = {
        ".js": "application/javascript",
        ".css": "text/css",
        ".woff": "font/woff",
        ".woff2": "font/woff2",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
      };
      cors(res);
      res.writeHead(200, {
        "Content-Type": types[ext] || "application/octet-stream",
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(data);
    } catch {
      json(res, 404, { error: "Not found" });
    }
    return;
  }

  // Login endpoint — no auth required
  if (pathname === "/api/login" && req.method === "POST") {
    await handleLogin(req, res);
    return;
  }

  // MCP endpoint — Streamable HTTP transport (auth via bearer token)
  if (pathname === "/mcp") {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    try {
      const { handleMcpRequest } = await import("../mcp/http-mcp.js");
      // Parse body for POST requests
      let parsedBody: unknown;
      if (req.method === "POST") {
        const raw = await readBody(req);
        try { parsedBody = JSON.parse(raw); } catch { /* leave undefined */ }
      }
      await handleMcpRequest(req, res, { baseUrl: serverUrl, authToken: token }, parsedBody);
    } catch (err: unknown) {
      if (!res.headersSent) {
        json(res, 500, { error: "MCP server error" });
      }
    }
    return;
  }

  // Vapi webhook — public (Vapi needs to reach it without a bearer token)
  if (pathname === "/api/webhooks/vapi" && req.method === "POST") {
    await handleVapiWebhook(req, res);
    return;
  }

  // Voice call TwiML — public (Twilio webhook, no auth)
  if (pathname === "/api/voice/twiml" && req.method === "POST") {
    cors(res);
    const handler = ctx?.bus.get("voice.twimlHandler") as (() => string | null) | null;
    const twiml = handler?.();
    if (twiml) {
      res.writeHead(200, { "Content-Type": "application/xml", "X-Content-Type-Options": "nosniff" });
      res.end(twiml);
    } else {
      json(res, 503, { error: "Voice call plugin not active" });
    }
    return;
  }

  // Voice call status — public (Twilio callback, no auth)
  if (pathname === "/api/voice/status" && req.method === "POST") {
    cors(res);
    try {
      const raw = await readBody(req);
      const body = Object.fromEntries(new URLSearchParams(raw));
      const handler = ctx?.bus.get("voice.statusHandler") as ((body: Record<string, unknown>) => void) | null;
      handler?.(body);
    } catch { /* ignore parse errors */ }
    json(res, 200, { ok: true });
    return;
  }

  // Voice call initiate — requires auth (called by MCP tool)
  if (pathname === "/api/voice/call" && req.method === "POST") {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    cors(res);
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      if (!ctx) { json(res, 503, { error: "Not initialized" }); return; }
      ctx.bus.emit("voice.call.request", {
        to: typeof body.to === "string" ? body.to : undefined,
        message: typeof body.message === "string" ? body.message : undefined,
        fromSession: typeof body.session === "string" ? body.session : undefined,
      });
      json(res, 200, { ok: true, message: "Call initiated" });
    } catch (err: unknown) {
      json(res, 500, { error: err instanceof Error ? err.message : "Internal error" });
    }
    return;
  }

  // Voice call speak — requires auth (called by MCP speak tool)
  if (pathname === "/api/voice/speak" && req.method === "POST") {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    cors(res);
    try {
      const raw = await readBody(req);
      const body = JSON.parse(raw);
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) { json(res, 400, { error: "text is required" }); return; }
      if (!ctx) { json(res, 503, { error: "Not initialized" }); return; }
      const handler = ctx.bus.get("voice.speakHandler") as ((text: string) => Promise<void>) | null;
      if (!handler) { json(res, 400, { error: "No active voice call" }); return; }
      await handler(text);
      json(res, 200, { ok: true });
    } catch (err: unknown) {
      json(res, 500, { error: err instanceof Error ? err.message : "Internal server error" });
    }
    return;
  }

  // Voice call active info — requires auth
  if (pathname === "/api/voice/active" && req.method === "GET") {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    cors(res);
    const handler = ctx?.bus.get("voice.activeHandler") as (() => Record<string, unknown> | null) | null;
    const info = handler?.();
    json(res, 200, info ?? { active: false });
    return;
  }

  // POST /api/hooks/:event — hook endpoint for bridge.js
  const hookMatch = pathname.match(/^\/api\/hooks\/([^/]+)$/);
  if (hookMatch && req.method === "POST") {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    const event = decodeURIComponent(hookMatch[1]);
    const router = ctx?.bus.get("web.hookRouter") as HookRouter | undefined;
    if (!router) { json(res, 503, { error: "Hook router not available" }); return; }
    try {
      const raw = await readBody(req);
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw); } catch { /* empty body is ok */ }
      const hookReq = {
        event,
        tool: typeof body.tool === "string" ? body.tool : undefined,
        input: typeof body.input === "string" ? body.input : undefined,
        sessionId: typeof body.sessionId === "string" ? body.sessionId : undefined,
      };
      const resp = await router.handleHook(event, hookReq);
      json(res, 200, resp);
    } catch {
      json(res, 200, { exitCode: 0 });
    }
    return;
  }

  // All other /api/* routes require auth
  if (pathname.startsWith("/api/")) {
    if (!checkToken(req)) { json(res, 401, { error: "Unauthorized" }); return; }
    await handleApi(req, res, pathname);
    return;
  }

  json(res, 404, { error: "Not found" });
}

// ── Vapi webhook (public, rate-limited) ───────────────────────────────

const vapiRateLimit = new Map<string, { count: number; resetAt: number }>();

async function handleVapiWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  cors(res);

  // Rate limit: 10 requests/min per IP
  const ip = req.socket.remoteAddress ?? "unknown";
  const now = Date.now();
  const entry = vapiRateLimit.get(ip);
  if (entry && now < entry.resetAt && entry.count >= 10) {
    res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
    res.end(JSON.stringify({ error: "Too many requests" }));
    return;
  }
  if (entry && now < entry.resetAt) {
    entry.count++;
  } else {
    vapiRateLimit.set(ip, { count: 1, resetAt: now + 60000 });
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid request body" });
    return;
  }

  // Validate: require a call object with an id
  const call = body.call as Record<string, unknown> | undefined;
  if (!call || typeof call.id !== "string") {
    json(res, 400, { error: "Missing call.id" });
    return;
  }

  // Emit on bus for notifications plugin to handle
  if (ctx) {
    ctx.bus.emit("vapi.callback", body);
  }

  json(res, 200, { ok: true });
}

async function handleApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
  if (!manager) { json(res, 500, { error: "Not initialized" }); return; }

  // GET /api/sessions
  if (pathname === "/api/sessions" && req.method === "GET") {
    json(res, 200, manager.list());
    return;
  }

  // GET /api/claude-sessions — list resumable Claude sessions for this project
  if (pathname === "/api/claude-sessions" && req.method === "GET") {
    try {
      const { listClaudeSessions } = await import("../claude-sessions.js");
      const sessions = await listClaudeSessions(ctx!.cwd);
      json(res, 200, sessions);
    } catch (err: unknown) {
      json(res, 500, { error: err instanceof Error ? err.message : "Failed to list sessions" });
    }
    return;
  }

  // POST /api/sessions
  if (pathname === "/api/sessions" && req.method === "POST") {
    try {
      const body = JSON.parse(await readBody(req));
      const id = typeof body.id === "string" ? body.id : `session-${Date.now()}`;
      const claudeArgs: string[] = [];
      if (typeof body.resumeId === "string" && body.resumeId.length > 0) {
        claudeArgs.push("--resume", body.resumeId);
      }
      const session = await manager.create(id, {
        profile: typeof body.profile === "string" ? body.profile : undefined,
        cwd: typeof body.cwd === "string" ? body.cwd : undefined,
        activate: body.activate === true,
        claudeArgs: claudeArgs.length > 0 ? claudeArgs : undefined,
        headless: body.headless === true,
      });
      json(res, 201, { id: session.id, profile: session.profile });
    } catch (err: unknown) {
      json(res, 400, { error: err instanceof Error ? err.message : "Failed to create session" });
    }
    return;
  }

  // GET /api/bus — snapshot of current bus state
  if (pathname === "/api/bus" && req.method === "GET") {
    const state: Record<string, unknown> = {};
    if (ctx) {
      for (const [k, v] of ctx.bus.getByPrefix("session.")) {
        if (k === "sessions.manager") continue;
        state[k] = v;
      }
      for (const [k, v] of ctx.bus.getByPrefix("status.")) {
        state[k] = v;
      }
    }
    json(res, 200, state);
    return;
  }

  // Audit API — GET /api/audit?limit=50&session=main&type=tool_call&turn=3
  if (pathname === "/api/audit" && req.method === "GET") {
    const auditLogger = ctx?.bus.get("audit.logger") as AuditLogger | undefined;
    if (!auditLogger) {
      json(res, 503, { error: "Audit logging not enabled. Start with --audit flag." });
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const limitParam = url.searchParams.get("limit");
    const limit = limitParam ? Math.min(Math.max(parseInt(limitParam, 10) || 50, 1), 500) : 50;
    const sessionFilter = url.searchParams.get("session") ?? undefined;
    const typeFilter = url.searchParams.get("type") ?? undefined;
    const turnParam = url.searchParams.get("turn");

    let entries;
    if (turnParam) {
      const turnNum = parseInt(turnParam, 10);
      if (isNaN(turnNum) || turnNum < 1) {
        json(res, 400, { error: "turn must be a positive integer" });
        return;
      }
      entries = auditLogger.readTurn(turnNum, sessionFilter);
    } else {
      entries = auditLogger.readRecent(limit, sessionFilter);
    }

    // Filter by type if specified
    if (typeFilter) {
      entries = entries.filter((e) => e.type === typeFilter);
    }

    json(res, 200, { entries, count: entries.length });
    return;
  }

  // POST /api/sessions/:id/chat — round-trip: submit prompt, wait for response, return it
  const chatMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/chat$/);
  if (chatMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(chatMatch[1]);
    await handleChat(req, res, sessionId);
    return;
  }

  // Reload API — POST /api/sessions/:id/reload
  const reloadMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/reload$/);
  if (reloadMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(reloadMatch[1]);
    await handleReload(req, res, sessionId);
    return;
  }

  // Recipe API routes — POST /api/sessions/:id/recipe/:action
  const recipeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/recipe\/([^/]+)$/);
  if (recipeMatch && req.method === "POST") {
    const sessionId = decodeURIComponent(recipeMatch[1]);
    const action = recipeMatch[2];
    await handleRecipeAction(req, res, sessionId, action);
    return;
  }

  // Session state endpoint — GET /api/sessions/:id/state
  const stateMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/state$/);
  if (stateMatch && req.method === "GET") {
    const sessionId = decodeURIComponent(stateMatch[1]);
    const state: Record<string, unknown> = {};
    if (ctx) {
      // Try per-session state first (works for active AND background sessions)
      const perSession = ctx.bus.get(`sessions.${sessionId}.state`);
      if (perSession) {
        state["session.state"] = perSession;
      }
      // Also include active session.* keys if this IS the active session
      const mgr = ctx.bus.get("sessions.manager") as SessionManager | undefined;
      if (mgr && mgr.activeId === sessionId) {
        for (const [k, v] of ctx.bus.getByPrefix("session.")) {
          if (k === "sessions.manager") continue;
          state[k] = v;
        }
        for (const [k, v] of ctx.bus.getByPrefix("status.")) {
          state[k] = v;
        }
        for (const [k, v] of ctx.bus.getByPrefix("recipe.")) {
          if (k === "recipe.executor") continue;
          state[k] = v;
        }
      }
    }
    json(res, 200, state);
    return;
  }

  // Match /api/sessions/:id/*
  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)(\/.*)?$/);
  if (sessionMatch) {
    const id = decodeURIComponent(sessionMatch[1]);
    const sub = sessionMatch[2] ?? "";

    // POST /api/sessions/:id/switch
    if (sub === "/switch" && req.method === "POST") {
      try { manager.switch(id); json(res, 200, { ok: true }); }
      catch (err: unknown) { json(res, 400, { error: err instanceof Error ? err.message : "Switch failed" }); }
      return;
    }

    // DELETE /api/sessions/:id — kill, wait for exit, then remove from session list
    if (!sub && req.method === "DELETE") {
      const session = manager.sessions.get(id);
      if (!session) { json(res, 404, { error: "Session not found" }); return; }

      if (session.exitCode !== undefined) {
        // Already exited — just remove
        manager.remove(id);
        json(res, 200, { ok: true, removed: true });
        return;
      }

      manager.kill(id);

      // Wait for exit (5s timeout), then remove
      const mgr = manager!;
      const exitPromise = new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          mgr.off("session-exit", onExit);
          resolve();
        }, 5000);
        const onExit = ({ id: exitId }: { id: string }) => {
          if (exitId === id) {
            clearTimeout(timer);
            mgr.off("session-exit", onExit);
            resolve();
          }
        };
        mgr.on("session-exit", onExit);
      });
      await exitPromise;

      try { manager.remove(id); } catch { /* still running somehow */ }
      json(res, 200, { ok: true, removed: true });
      return;
    }

    // PATCH /api/sessions/:id (rename)
    if (!sub && req.method === "PATCH") {
      try {
        const body = JSON.parse(await readBody(req));
        if (typeof body.name !== "string") { json(res, 400, { error: "name required" }); return; }
        manager.rename(id, body.name);
        json(res, 200, { ok: true });
      } catch (err: unknown) {
        json(res, 400, { error: err instanceof Error ? err.message : "Rename failed" });
      }
      return;
    }

    // POST /api/sessions/:id/input — inject text into session PTY
    if (sub === "/input" && req.method === "POST") {
      const session = manager.sessions.get(id);
      if (!session) { json(res, 404, { error: "Session not found" }); return; }
      if (session.exitCode !== undefined) { json(res, 400, { error: "Session has exited" }); return; }
      try {
        const body = JSON.parse(await readBody(req));
        if (typeof body.data !== "string") { json(res, 400, { error: "data required" }); return; }
        session.pty.write(body.data);
        json(res, 200, { ok: true });
      } catch {
        json(res, 400, { error: "Invalid request body" });
      }
      return;
    }
  }

  json(res, 404, { error: "Not found" });
}

// ── WebSocket handling ───────────────────────────────────────────────

function handleTerminalUpgrade(ws: WebSocket, req: IncomingMessage): void {
  if (!manager) { ws.close(1011, "Not initialized"); return; }

  const url = new URL(req.url ?? "/", "http://localhost");
  const parts = url.pathname.split("/");
  // /ws/terminal/:id → parts = ["", "ws", "terminal", id]
  const sessionId = decodeURIComponent(parts[3] ?? "");
  const session = manager.sessions.get(sessionId);

  if (!session) { ws.close(1008, `Session "${sessionId}" not found`); return; }

  const client: TerminalClient = { ws, sessionId };
  terminalClients.add(client);

  // Send scrollback for context
  if (session.scrollback.length > 0) {
    ws.send(JSON.stringify({ type: "scrollback", data: session.scrollback.join("\n") }));
  }

  // Forward PTY output to this client
  const onData = (data: string) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "output", data }));
    }
  };
  session.pty.on("data", onData);

  // Handle input from browser
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "input" && typeof msg.data === "string") {
        // Strip Ctrl+Z — would suspend the PTY child from web with no recovery
        const cleaned = msg.data.replace(/\x1a/g, "");
        if (cleaned) session.pty.write(cleaned);
      } else if (msg.type === "resize" && typeof msg.cols === "number" && typeof msg.rows === "number") {
        session.pty.resize(msg.cols, msg.rows);
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.on("close", () => {
    session.pty.off("data", onData);
    terminalClients.delete(client);
  });
}

function handleEventsUpgrade(ws: WebSocket): void {
  if (!manager) { ws.close(1011, "Not initialized"); return; }

  const client: EventClient = { ws };
  eventClients.add(client);

  // Send current session list on connect
  ws.send(JSON.stringify({ type: "sessions", list: manager.list() }));

  ws.on("close", () => { eventClients.delete(client); });
}

function handleClaudioUpgrade(ws: WebSocket): void {
  if (!ctx) { ws.close(1011, "Not initialized"); return; }

  const terminal = new ClaudioTerminal({
    writeFn: (s) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "output", data: s }));
      }
    },
    ctx,
    onExit: () => {
      // "exit" in web REPL just closes the WS connection
      ws.close(1000, "User exited");
    },
    columns: 120, // Reasonable default for web terminals
  });

  const client: ClaudioClient = { ws, terminal };
  claudioClients.add(client);

  // Activate and show welcome prompt
  terminal.active = true;
  terminal.drawHeader();
  terminal.write("\r\nType 'help' for commands, 'exit' to close.\r\n\r\n");
  terminal.drawPrompt();

  // Handle input from browser
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "input" && typeof msg.data === "string") {
        // Strip Ctrl+Z
        const cleaned = msg.data.replace(/\x1a/g, "");
        if (cleaned) terminal.onKeystroke(cleaned);
      } else if (msg.type === "resize" && typeof msg.cols === "number") {
        // Could update columns dynamically if needed
      }
    } catch {
      // Ignore malformed messages
    }
  });

  ws.on("close", () => {
    terminal.reset();
    claudioClients.delete(client);
  });
}

function broadcastEvent(event: unknown): void {
  const msg = JSON.stringify(event);
  for (const client of eventClients) {
    if (client.ws.readyState === client.ws.OPEN) {
      client.ws.send(msg);
    }
  }
}

function broadcastSessionList(): void {
  if (!manager) return;
  broadcastEvent({ type: "sessions", list: manager.list() });
}

// Notify terminal clients when their session exits
function notifyTerminalExit(sessionId: string, code: number): void {
  const msg = JSON.stringify({ type: "session-exit", code });
  for (const client of terminalClients) {
    if (client.sessionId === sessionId && client.ws.readyState === client.ws.OPEN) {
      client.ws.send(msg);
    }
  }
}

// ── Chat handler (round-trip: prompt → response) ────────────────────

async function handleChat(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  if (!manager || !ctx) {
    json(res, 500, { error: "Not initialized" });
    return;
  }

  const session = manager.sessions.get(sessionId);
  if (!session) {
    json(res, 404, { error: "Session not found" });
    return;
  }
  if (session.exitCode !== undefined) {
    json(res, 400, { error: "Session has exited" });
    return;
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    if (raw.trim()) body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid request body" });
    return;
  }

  // Determine if this is a cross-session message (has explicit "from" that differs from target).
  // Cross-session messages always go direct-to-PTY, bypassing the recipe executor.
  // The executor path (with preconditions/patterns) is only for web UI user input.
  const fromSession = typeof body.from === "string" && body.from ? body.from : null;
  const isCrossSession = fromSession !== null && fromSession !== sessionId;
  const isActiveSession = manager.activeId === sessionId;
  const executor = ctx.bus.get("recipe.executor") as RecipeExecutor | undefined;

  // Only enforce recipe check for non-cross-session messages to the active session
  if (isActiveSession && !isCrossSession) {
    if (!executor) {
      json(res, 503, { error: "Recipe engine not available" });
      return;
    }
    if (executor.isRunning) {
      json(res, 409, { error: "A recipe is already running" });
      return;
    }
  }

  const rawPrompt = body.prompt as string;
  if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
    json(res, 400, { error: "prompt required" });
    return;
  }

  // Wrap cross-session messages in <claudio-message> tags so the receiving
  // Claude knows this is a peer message, not user input or prompt injection.
  const prompt = isCrossSession
    ? `<claudio-message from="${fromSession}">\n${rawPrompt}\n</claudio-message>`
    : rawPrompt;

  // Fire-and-forget by default. Set wait=true for synchronous response.
  const wantResponse = body.wait === true;
  const timeoutMs = typeof body.timeout === "number"
    ? Math.min(Math.max(body.timeout * 1000, 5000), 600000)
    : 120000;

  const bus = ctx.bus;

  // Set up response listener BEFORE submitting (only if waiting for response)
  let responsePromise: Promise<string> | null = null;
  let abortListener: () => void = () => {};

  if (wantResponse) {
    const perSessionState = bus.get(`sessions.${sessionId}.state`) as Record<string, unknown> | undefined;
    const oldMessage = (perSessionState?.lastMessage as string) ?? "";
    const eventName = `sessions.${sessionId}.message`;

    responsePromise = new Promise<string>((resolve, reject) => {
      const onMessage = (data?: unknown) => {
        const message = typeof data === "string" ? data : "";
        if (!message || message === oldMessage) return;
        clearTimeout(timer);
        bus.off(eventName, onMessage);
        setTimeout(() => resolve(message), 800);
      };

      const timer = setTimeout(() => {
        bus.off(eventName, onMessage);
        const state = bus.get(`sessions.${sessionId}.state`) as Record<string, unknown> | undefined;
        const current = (state?.lastMessage as string) ?? "";
        if (current && current !== oldMessage) {
          resolve(current);
        } else {
          reject(new Error(`Timeout after ${Math.round(timeoutMs / 1000)}s waiting for response`));
        }
      }, timeoutMs);

      abortListener = () => {
        clearTimeout(timer);
        bus.off(eventName, onMessage);
      };

      bus.on(eventName, onMessage);
    });
  }

  // Deliver the message
  // Cross-session messages always go direct-to-PTY (bypasses recipe executor).
  // Only web UI user input to the active session uses the executor.
  try {
    if (isActiveSession && !isCrossSession && executor) {
      const submitResult = await executor.run(submitPrompt(prompt));
      if (!submitResult.ok) {
        abortListener();
        json(res, 500, { error: submitResult.error ?? "Failed to submit prompt" });
        return;
      }
    } else {
      const pty = session.pty;
      if (!pty) {
        abortListener();
        json(res, 500, { error: "Session has no PTY" });
        return;
      }
      pty.write("\x15"); // Ctrl+U — clear input line
      await new Promise(r => setTimeout(r, 100));
      pty.write(prompt);
      await new Promise(r => setTimeout(r, 200));
      pty.write("\r"); // Enter

      // Verify delivery: watch for any PTY output (JSONL) after sending Enter.
      // If nothing comes back, the \r didn't fire — retry up to 3 times.
      const MAX_RETRIES = 3;
      const RETRY_WAIT_MS = 1500;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        const gotOutput = await new Promise<boolean>((resolve) => {
          const onData = () => { cleanup(); resolve(true); };
          const timer = setTimeout(() => { cleanup(); resolve(false); }, RETRY_WAIT_MS);
          const cleanup = () => { pty.removeListener("data", onData); clearTimeout(timer); };
          pty.once("data", onData);
        });
        if (gotOutput) break;
        // No output — resend Enter
        pty.write("\r");
      }
    }

    // Fire-and-forget: return immediately after delivery
    if (!wantResponse || !responsePromise) {
      json(res, 200, { delivered: true, session: sessionId });
      return;
    }

    // Synchronous mode: wait for Claude's response
    const response = await responsePromise;
    json(res, 200, { delivered: true, response });
  } catch (err: unknown) {
    abortListener();
    const isTimeout = err instanceof Error && err.message.includes("Timeout");
    json(res, isTimeout ? 504 : 500, {
      error: err instanceof Error ? err.message : "Chat failed",
    });
  }
}

// ── Recipe API handler ───────────────────────────────────────────────

async function handleRecipeAction(
  req: IncomingMessage,
  res: ServerResponse,
  _sessionId: string,
  action: string,
): Promise<void> {
  const executor = ctx?.bus.get("recipe.executor") as RecipeExecutor | undefined;
  if (!executor) {
    json(res, 503, { error: "Recipe engine not available" });
    return;
  }

  if (executor.isRunning) {
    json(res, 409, { error: "A recipe is already running" });
    return;
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    if (raw.trim()) body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid request body" });
    return;
  }

  try {
    switch (action) {
      case "switch_model": {
        const model = body.model as string;
        if (typeof model !== "string" || !model.trim()) {
          json(res, 400, { error: "model required" });
          return;
        }
        const thinking = typeof body.thinking === "number" ? body.thinking : undefined;
        const result = await executor.run(switchModel(model, thinking));
        json(res, result.ok ? 200 : 500, result);
        return;
      }
      case "switch_mode": {
        const mode = body.mode as string;
        if (!["default", "accept-edits", "bypass", "plan"].includes(mode)) {
          json(res, 400, { error: "mode must be: default, accept-edits, bypass, plan" });
          return;
        }
        const result = await executor.run(
          switchPermissionMode(mode as "default" | "accept-edits" | "bypass" | "plan"),
        );
        json(res, result.ok ? 200 : 500, result);
        return;
      }
      case "submit_prompt": {
        const text = body.text as string;
        if (typeof text !== "string" || !text.trim()) {
          json(res, 400, { error: "text required" });
          return;
        }
        // Record in audit log if enabled
        const auditLogger = ctx?.bus.get("audit.logger") as AuditLogger | undefined;
        if (auditLogger) {
          const model = ctx?.bus.get("session.model") as string | undefined;
          const mode = ctx?.bus.get("session.mode") as string | undefined;
          auditLogger.session = _sessionId;
          auditLogger.promptSubmitted({
            source: "api",
            text,
            model: model ?? undefined,
            mode: mode ?? undefined,
          });
        }
        const result = await executor.run(submitPrompt(text));
        json(res, result.ok ? 200 : 500, result);
        return;
      }
      case "wait_idle": {
        const timeout = typeof body.timeout === "number"
          ? Math.min(Math.max(body.timeout * 1000, 1000), 600000)
          : 120000;
        const result = await executor.run(waitForIdle(timeout));
        json(res, result.ok ? 200 : 500, result);
        return;
      }
      case "interrupt": {
        const result = await executor.run(interruptResponse());
        json(res, result.ok ? 200 : 500, result);
        return;
      }
      case "approve": {
        const type = body.type as string;
        if (type === "plan") {
          const result = await executor.run(approvePlan());
          json(res, result.ok ? 200 : 500, result);
        } else if (type === "tool") {
          const result = await executor.run(approveToolUse());
          json(res, result.ok ? 200 : 500, result);
        } else {
          json(res, 400, { error: "type must be: plan or tool" });
        }
        return;
      }
      case "reject": {
        const type = body.type as string;
        if (type === "plan") {
          const result = await executor.run(rejectPlan());
          json(res, result.ok ? 200 : 500, result);
        } else if (type === "tool") {
          const result = await executor.run(rejectToolUse());
          json(res, result.ok ? 200 : 500, result);
        } else {
          json(res, 400, { error: "type must be: plan or tool" });
        }
        return;
      }
      case "ralph": {
        if (body.active === true) {
          ctx?.bus.emit("ralph.command", "on");
        } else if (body.active === false) {
          ctx?.bus.emit("ralph.command", "off");
        } else {
          ctx?.bus.emit("ralph.command", "toggle");
        }
        json(res, 200, { ok: true });
        return;
      }
      default:
        json(res, 404, { error: `Unknown recipe action: ${action}` });
    }
  } catch (err: unknown) {
    json(res, 500, { error: err instanceof Error ? err.message : "Recipe execution failed" });
  }
}

// ── HTML serving ─────────────────────────────────────────────────────

let cachedHtml: string | null = null;

function getHtml(): string {
  if (cachedHtml) return cachedHtml;
  try {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    // In dist: dist/builtin/web-server.js → look for ../web/index.html
    // In src: src/builtin/web-server.ts → look for ../web/index.html
    const htmlPath = path.resolve(__dirname, "../web/index.html");
    cachedHtml = readFileSync(htmlPath, "utf-8");
  } catch {
    cachedHtml = "<html><body><h1>Claudio Web Terminal</h1><p>index.html not found</p></body></html>";
  }
  return cachedHtml;
}

function getServiceWorker(): string {
  return `// Claudio Service Worker — cache static assets, enable push notifications
const CACHE = 'claudio-v1';
const STATIC = ['/', '/manifest.json'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(STATIC)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then(names =>
      Promise.all(names.filter(n => n !== CACHE).map(n => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  // Network-first for API/WS, cache-first for static
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws/')) return;
  e.respondWith(
    caches.match(e.request).then(cached => cached || fetch(e.request).then(resp => {
      if (resp.ok) {
        const clone = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, clone));
      }
      return resp;
    }))
  );
});

// Push notification handler
self.addEventListener('push', (e) => {
  const data = e.data ? e.data.json() : { title: 'Claudio', body: 'Event received' };
  e.waitUntil(
    self.registration.showNotification(data.title || 'Claudio', {
      body: data.body || '',
      icon: data.icon || '',
      tag: data.tag || 'claudio-push',
    })
  );
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then(list => {
    if (list.length > 0) { list[0].focus(); return; }
    clients.openWindow('/');
  }));
});
`;
}

// ── Plugin definition ────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "web-server",
  description: "HTTP/WS server for remote terminal access",
  order: { priority: -30 },

  flags: [
    { name: "--no-web", type: "boolean", description: "Disable web server entirely", default: false },
    { name: "--web-port", type: "number", description: "Web server port (auto-probed 3100-3199 if omitted)" },
    { name: "--web-token", type: "string", description: "Auth token (auto-generated if omitted)" },
    { name: "--web-password", type: "string", description: "Login password (or set CLAUDIO_WEB_PASSWORD env var)" },
  ],

  bridgeHandlers: {
    async PreToolUse(req) {
      broadcastEvent({ type: "hook", event: "PreToolUse", tool: req.tool, session: manager?.activeId });
      return { exitCode: 0 };
    },
    async PostToolUse(req) {
      broadcastEvent({ type: "hook", event: "PostToolUse", tool: req.tool, session: manager?.activeId });
      return { exitCode: 0 };
    },
    async Notification(req) {
      broadcastEvent({ type: "hook", event: "Notification", session: manager?.activeId });
      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (pluginCtx.flags["--no-web"]) return;

    ctx = pluginCtx;
    const explicitPort = pluginCtx.flags["--web-port"] as number | undefined;
    token = (pluginCtx.flags["--web-token"] as string) || randomBytes(24).toString("base64url");

    // Resolve password (flag > env > stored hash > interactive prompt)
    password = await resolvePassword(pluginCtx.flags["--web-password"] as string | undefined);

    // Hot-reload Layer A: bus event → invalidate cache + broadcast reload to browsers
    pluginCtx.bus.on("hot-reload.web", () => {
      cachedHtml = null;
      broadcastEvent({ type: "reload" });
    });

    // Get manager from bus (set by cli.ts before plugin init... actually set after)
    // We'll grab it lazily on first request, or subscribe for it
    const busManager = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
    if (busManager) {
      wireManager(busManager);
    } else {
      // Manager not yet on bus — wait for it
      const check = () => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr) { wireManager(mgr); pluginCtx.bus.off("session", check); }
      };
      pluginCtx.bus.on("session", check);
      // Also do a deferred check since manager is set right after plugin init
      setTimeout(() => {
        const mgr = pluginCtx.bus.get("sessions.manager") as SessionManager | undefined;
        if (mgr && !manager) wireManager(mgr);
      }, 100);
    }

    // Create plain HTTP server (loopback-only — use ngrok for remote access)
    server = createHttpServer(handleRequest);

    // WebSocket servers (noServer mode — we handle upgrade ourselves)
    wssTerminal = new WebSocketServer({ noServer: true });
    wssEvents = new WebSocketServer({ noServer: true });
    wssClaudio = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const pathname = url.pathname;

      // /ws/media-stream is called by Twilio — cannot send auth headers
      if (pathname !== "/ws/media-stream" && !checkToken(req)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      if (pathname.startsWith("/ws/terminal/")) {
        wssTerminal!.handleUpgrade(req, socket, head, (ws) => handleTerminalUpgrade(ws, req));
      } else if (pathname === "/ws/events") {
        wssEvents!.handleUpgrade(req, socket, head, (ws) => handleEventsUpgrade(ws));
      } else if (pathname === "/ws/claudio") {
        wssClaudio!.handleUpgrade(req, socket, head, (ws) => handleClaudioUpgrade(ws));
      } else if (pathname === "/ws/media-stream") {
        // Voice call media stream — delegate to voice-call plugin
        const handler = ctx?.bus.get("voice.wsHandler") as ((ws: WebSocket) => void) | null;
        if (handler) {
          const wssMedia = new WebSocketServer({ noServer: true });
          wssMedia.handleUpgrade(req, socket, head, (ws) => handler(ws));
        } else {
          socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
          socket.destroy();
        }
      } else {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
      }
    });

    // Auto-port probe: try explicit port, or 3100-3199 (loopback only)
    const port = await autoBindServer(server, explicitPort);
    serverUrl = `http://localhost:${port}`;

    const { console: cc } = await import("../console.js");
    const { showToast } = await import("../tmux.js");
    cc.info(`Web UI: ${serverUrl}`);
    showToast({ message: `\x1b[36mWeb UI: ${serverUrl}\x1b[0m`, durationMs: 5000 });

    // Expose URL + token + port on bus for reload endpoint and other plugins
    pluginCtx.bus.set("web.url", serverUrl);
    pluginCtx.bus.set("web.token", token);
    pluginCtx.bus.set("web.port", port);

    // Write state file for MCP discovery
    writeStateFile(port, pluginCtx.profile, pluginCtx.cwd);

    // NOTE: Do NOT inject mcpServers into plugin.json — Claude Code's plugin loader
    // hangs when it encounters URL-based MCP transport ("url" field). Only stdio-based
    // MCP ("command" + "args") works in plugin.json. The MCP server is still available
    // at ${serverUrl}/mcp for direct connection via settings.json or other MCP clients.

    // Update sessions list in state file when sessions change
    if (busManager) {
      updateStateFileSessions(busManager);
    }
  },

  async destroy() {
    // Remove state file
    deleteStateFile();

    // Clean up bus listener
    if (busCleanup) { busCleanup(); busCleanup = null; }

    // Close all WS connections
    for (const client of terminalClients) client.ws.close(1001, "Server shutting down");
    for (const client of eventClients) client.ws.close(1001, "Server shutting down");
    for (const client of claudioClients) { client.terminal.reset(); client.ws.close(1001, "Server shutting down"); }
    terminalClients.clear();
    eventClients.clear();
    claudioClients.clear();

    wssTerminal?.close();
    wssEvents?.close();
    wssClaudio?.close();

    // Close MCP transports
    try {
      const { closeMcpTransports } = await import("../mcp/http-mcp.js");
      await closeMcpTransports();
    } catch {
      // MCP module may not have been loaded
    }

    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  },
};

// ── Auto-port binding ─────────────────────────────────────────────────

async function autoBindServer(srv: HttpServer, explicitPort?: number): Promise<number> {
  if (explicitPort) {
    await new Promise<void>((resolve, reject) => {
      srv.on("error", reject);
      srv.listen(explicitPort, "127.0.0.1", () => resolve());
    });
    return explicitPort;
  }

  // Probe 3100-3199 for a free port (loopback only)
  for (let port = 3100; port < 3200; port++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE") { reject(err); return; }
          reject(err);
        };
        srv.once("error", onError);
        srv.listen(port, "127.0.0.1", () => {
          srv.removeListener("error", onError);
          resolve();
        });
      });
      return port;
    } catch (err: unknown) {
      if (err instanceof Error && "code" in err && (err as NodeJS.ErrnoException).code === "EADDRINUSE") {
        continue;
      }
      throw err;
    }
  }
  throw new Error("No free port in range 3100-3199");
}

// ── Reload handler ───────────────────────────────────────────────────

async function handleReload(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
): Promise<void> {
  if (!manager || !ctx) {
    json(res, 500, { error: "Not initialized" });
    return;
  }

  const session = manager.sessions.get(sessionId);
  if (!session) {
    json(res, 404, { error: "Session not found" });
    return;
  }
  if (session.exitCode !== undefined) {
    json(res, 400, { error: "Session has already exited" });
    return;
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await readBody(req);
    if (raw.trim()) body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Invalid request body" });
    return;
  }

  const prompt = typeof body.prompt === "string" ? body.prompt : undefined;
  const reason = typeof body.reason === "string" ? body.reason : "reload";

  // Get resume ID before killing
  const resumeId = ctx.bus.get("session.resumeId") as string | undefined;
  if (!resumeId) {
    json(res, 400, { error: "No resume ID available — session needs at least one exchange first" });
    return;
  }

  // Snapshot current state for the continuation prompt
  const model = ctx.bus.get("session.model") as string | undefined;
  const mode = ctx.bus.get("session.mode") as string | undefined;

  const { console: cc } = await import("../console.js");
  cc.info(`Reloading session "${sessionId}" (reason: ${reason})`);

  // Kill the session
  manager.kill(sessionId);

  // Wait for exit (timeout 10s)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timeout waiting for session exit")), 10000);
      const onExit = ({ id }: { id: string }) => {
        if (id === sessionId) {
          clearTimeout(timer);
          manager!.off("session-exit", onExit);
          resolve();
        }
      };
      // Check if already exited
      const s = manager!.sessions.get(sessionId);
      if (s?.exitCode !== undefined) { clearTimeout(timer); resolve(); return; }
      manager!.on("session-exit", onExit);
    });
  } catch {
    json(res, 500, { error: "Timeout waiting for session to exit" });
    return;
  }

  // Remove the exited session so we can reuse the ID
  manager.remove(sessionId);

  // Respawn with --resume
  try {
    await manager.create(sessionId, {
      activate: true,
      claudeArgs: ["--resume", resumeId],
    });
  } catch (err: unknown) {
    json(res, 500, { error: `Failed to respawn: ${err instanceof Error ? err.message : "unknown"}` });
    return;
  }

  // Wait for idle (poll bus, timeout 30s)
  const executor = ctx.bus.get("recipe.executor") as RecipeExecutor | undefined;
  if (executor) {
    try {
      await executor.run(waitForIdle(30000));
    } catch {
      // Best effort — continue even if idle detection times out
    }
  }

  // Build and submit continuation prompt if provided
  if (prompt) {
    const continuationParts = [
      `[Claudio reload — reason: ${reason}]`,
      model ? `Previous model: ${model}` : null,
      mode ? `Previous mode: ${mode}` : null,
      "",
      prompt,
    ].filter(Boolean);

    const continuationText = continuationParts.join("\n");

    if (executor) {
      // Fire-and-forget — don't await the full response
      executor.run(submitPrompt(continuationText)).catch(() => {});
    }
  }

  json(res, 200, { ok: true, resumeId });
}

// ── State file (MCP discovery) ────────────────────────────────────────

function writeStateFile(port: number, profile: string, cwd: string): void {
  const dir = path.join(homedir(), ".claudio", "instances");
  try { mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
  stateFilePath = path.join(dir, `${process.pid}.json`);
  const state = {
    url: `http://localhost:${port}`,
    token,
    pid: process.pid,
    profile,
    cwd,
    startedAt: new Date().toISOString(),
    sessions: manager ? manager.list().map(s => s.id) : [],
    activeSession: manager?.activeId ?? null,
  };
  writeFileSync(stateFilePath, JSON.stringify(state, null, 2));

  // Back-compat: also write legacy web-state.json (external tools may read it)
  const legacyPath = path.join(homedir(), ".claudio", "web-state.json");
  try { writeFileSync(legacyPath, JSON.stringify(state, null, 2)); } catch { /* best-effort */ }
}

function updateStateFileSessions(mgr: SessionManager): void {
  if (!stateFilePath) return;
  // Re-write sessions list + active session whenever sessions change
  const update = () => {
    if (!stateFilePath) return;
    try {
      const raw = readFileSync(stateFilePath, "utf-8");
      const state = JSON.parse(raw);
      state.sessions = mgr.list().map(s => s.id);
      state.activeSession = mgr.activeId || null;
      writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
    } catch { /* state file may have been deleted */ }
  };
  mgr.on("session-created", update);
  mgr.on("session-exit", update);
  mgr.on("session-switch", update);
}

function deleteStateFile(): void {
  if (stateFilePath) {
    try { unlinkSync(stateFilePath); } catch { /* already gone */ }
    stateFilePath = null;
  }
}

// ── Manager wiring (called once manager is available) ────────────────

function wireManager(mgr: SessionManager): void {
  manager = mgr;
  updateStateFileSessions(mgr);

  // Bus event forwarding — broadcast state diffs on "status" events (throttled)
  if (ctx) {
    let lastSnapshot = 0;
    let prevState: Record<string, string> = {};
    const statusListener = () => {
      const now = Date.now();
      if (now - lastSnapshot < 1000) return;
      lastSnapshot = now;

      const changes: Record<string, unknown> = {};
      const currentState: Record<string, string> = {};
      for (const [k, v] of ctx!.bus.getByPrefix("session.")) {
        if (k === "sessions.manager") continue;
        const serialized = JSON.stringify(v) ?? "null";
        currentState[k] = serialized;
        if (prevState[k] !== serialized) changes[k] = v;
      }
      for (const [k, v] of ctx!.bus.getByPrefix("status.")) {
        const serialized = JSON.stringify(v) ?? "null";
        currentState[k] = serialized;
        if (prevState[k] !== serialized) changes[k] = v;
      }
      prevState = currentState;
      if (Object.keys(changes).length > 0) {
        broadcastEvent({ type: "bus", changes });
      }
    };
    ctx.bus.on("status", statusListener);
    busCleanup = () => ctx!.bus.off("status", statusListener);
  }

  // Wire existing sessions
  for (const [, session] of mgr.sessions) {
    wireSession(session);
  }

  // Wire future sessions
  mgr.on("session-created", (session: Session) => {
    wireSession(session);
    broadcastEvent({ type: "session.created", id: session.id, profile: session.profile });
    broadcastSessionList();
  });

  mgr.on("session-exit", ({ id, code }: { id: string; code: number }) => {
    notifyTerminalExit(id, code);
    broadcastEvent({ type: "session.exited", id, code });
    broadcastSessionList();
  });

  mgr.on("session-switch", ({ from, to }: { from: string; to: string }) => {
    broadcastEvent({ type: "session.switched", from, to });
    broadcastSessionList();
  });
}

function wireSession(_session: Session): void {
  // Per-session PTY data is wired lazily when a terminal WS connects
  // (in handleTerminalUpgrade). No need to eagerly subscribe here.
}

export default plugin;
