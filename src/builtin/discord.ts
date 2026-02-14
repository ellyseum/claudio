/**
 * Discord plugin — bidirectional Claude session ↔ Discord relay.
 *
 * OUTBOUND: Bridge handlers (PostToolUse, Notification) → webhook embeds
 * INBOUND:  Discord messages → Carapace scan → PTY injection
 * RESPONSE: session.message bus events → Discord channel reply
 *
 * Activated by --discord flag. Secrets from ~/.secrets/discord.env.
 *
 * Security: All inbound text passes through Carapace scan(). If Carapace
 * is not installed, inbound relay is completely disabled (fail closed).
 * Outbound works without Carapace — it's Claude's output, not untrusted input.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { ClaudioPlugin, PluginContext } from "../plugin-api.js";
import { RateLimiter, type DiscordEmbed } from "../discord/rate-limiter.js";
import { WebhookClient } from "../discord/webhook.js";
import { ResponseCapture } from "../discord/response-capture.js";
import {
  sessionStartEmbed,
  toolCallEmbed,
  fileEditEmbed,
  gitCommitEmbed,
  errorEmbed,
  sessionEndEmbed,
} from "../discord/embeds.js";

// ── Plugin state ────────────────────────────────────────────────────

let ctx: PluginContext | null = null;
let webhook: WebhookClient | null = null;
let rateLimiter: RateLimiter | null = null;
let responseCapture: ResponseCapture | null = null;
let bot: InstanceType<typeof import("../discord/bot.js").DiscordBot> | null = null;

// Track recent file edits for batching
let editBatch: { files: string[]; timer: ReturnType<typeof setTimeout> | null } = {
  files: [],
  timer: null,
};

// ── Secret loading ──────────────────────────────────────────────────

interface DiscordSecrets {
  webhookUrl?: string;
  botToken?: string;
  channelId?: string;
}

function loadSecrets(): DiscordSecrets {
  const envPath = join(homedir(), ".secrets", "discord.env");
  const result: DiscordSecrets = {};

  try {
    const content = readFileSync(envPath, "utf-8");
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eqIdx = trimmed.indexOf("=");
      if (eqIdx === -1) continue;
      const key = trimmed.slice(0, eqIdx).trim();
      const value = trimmed.slice(eqIdx + 1).trim();

      switch (key) {
        case "DISCORD_WEBHOOK_URL":
          result.webhookUrl = value;
          break;
        case "DISCORD_BOT_TOKEN":
          result.botToken = value;
          break;
        case "DISCORD_CHANNEL_ID":
          result.channelId = value;
          break;
      }
    }
  } catch {
    // File not found or unreadable — secrets will be undefined
  }

  return result;
}

// ── Bridge handler helpers ──────────────────────────────────────────

/** Parse PostToolUse input to extract tool name and relevant info */
function parseToolInput(input: string | undefined): { tool: string; args: Record<string, unknown> } | null {
  if (!input) return null;
  try {
    const parsed = typeof input === "string" ? JSON.parse(input) : input;
    return {
      tool: parsed.tool_name ?? parsed.tool ?? "unknown",
      args: parsed.tool_input ?? parsed.input ?? {},
    };
  } catch {
    return null;
  }
}

/** Create a summary string from tool args (file paths only, never content) */
function summarizeTool(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case "Bash":
      return typeof args.command === "string"
        ? args.command.slice(0, 200)
        : "shell command";
    case "Write":
    case "Read":
    case "Edit":
      return typeof args.file_path === "string"
        ? args.file_path.slice(0, 200)
        : "file operation";
    case "Glob":
      return typeof args.pattern === "string"
        ? args.pattern.slice(0, 200)
        : "file search";
    case "Grep":
      return typeof args.pattern === "string"
        ? `/${args.pattern}/`.slice(0, 200)
        : "content search";
    default:
      return tool;
  }
}

/** Check if a Bash command is a git commit */
function isGitCommit(args: Record<string, unknown>): string | null {
  if (typeof args.command !== "string") return null;
  const cmd = args.command;
  if (!cmd.includes("git commit")) return null;

  // Extract commit message from -m flag
  const mFlag = cmd.match(/-m\s+["']([^"']+)["']/);
  if (mFlag) return mFlag[1];

  // Heredoc pattern
  const heredoc = cmd.match(/<<'?EOF'?\s*\n([\s\S]*?)\nEOF/);
  if (heredoc) return heredoc[1].trim().split("\n")[0];

  return "committed";
}

/** Flush batched file edits as a single embed */
function flushEditBatch(): void {
  if (editBatch.files.length === 0) return;
  const files = [...editBatch.files];
  editBatch.files = [];
  if (editBatch.timer) {
    clearTimeout(editBatch.timer);
    editBatch.timer = null;
  }
  if (rateLimiter) {
    rateLimiter.enqueue(fileEditEmbed(files.length, files));
  }
}

// ── Plugin ──────────────────────────────────────────────────────────

const plugin: ClaudioPlugin = {
  name: "discord",
  description: "Discord Relay",

  // After session-parser (needs parsed state), after audit
  order: { priority: 10, after: ["session-parser", "audit"] },

  flags: [
    { name: "--discord", type: "boolean", description: "Enable Discord relay", default: false },
    { name: "--discord-channel", type: "string", description: "Discord channel ID override" },
  ],

  bridgeHandlers: {
    async PostToolUse(req) {
      if (!rateLimiter) return { exitCode: 0 };

      const info = parseToolInput(req.input);
      if (!info) return { exitCode: 0 };

      const { tool, args } = info;

      // Skip noisy read-only tools
      if (["Read", "Glob", "Grep", "WebSearch", "WebFetch"].includes(tool)) {
        return { exitCode: 0 };
      }

      // Git commits get special embeds
      if (tool === "Bash") {
        const commitMsg = isGitCommit(args);
        if (commitMsg) {
          rateLimiter.enqueue(gitCommitEmbed(commitMsg));
          return { exitCode: 0 };
        }
      }

      // Batch file edits (Write, Edit)
      if (tool === "Write" || tool === "Edit") {
        const filePath = typeof args.file_path === "string" ? args.file_path : "unknown";
        if (!editBatch.files.includes(filePath)) {
          editBatch.files.push(filePath);
        }
        // Reset batch timer — flush after 5s of no more edits
        if (editBatch.timer) clearTimeout(editBatch.timer);
        editBatch.timer = setTimeout(flushEditBatch, 5000);
        return { exitCode: 0 };
      }

      // Everything else gets a generic tool embed
      const summary = summarizeTool(tool, args);
      rateLimiter.enqueue(toolCallEmbed(tool, summary));
      return { exitCode: 0 };
    },

    async Notification(req) {
      if (!rateLimiter) return { exitCode: 0 };

      // Try to extract error message from notification
      let message = "notification received";
      if (req.input) {
        try {
          const parsed = typeof req.input === "string" ? JSON.parse(req.input) : req.input;
          message = parsed.message ?? parsed.text ?? String(req.input).slice(0, 200);
        } catch {
          message = String(req.input).slice(0, 200);
        }
      }

      rateLimiter.enqueue(errorEmbed(message));
      return { exitCode: 0 };
    },
  },

  async init(pluginCtx) {
    if (!pluginCtx.flags["--discord"]) return;

    ctx = pluginCtx;
    const secrets = loadSecrets();
    const channelId = (pluginCtx.flags["--discord-channel"] as string) || secrets.channelId;

    // ── Outbound setup (webhook) ──
    if (secrets.webhookUrl) {
      try {
        webhook = new WebhookClient(secrets.webhookUrl);
        rateLimiter = new RateLimiter((embeds) => webhook!.send(embeds));
        console.error("[discord] webhook: configured");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "invalid webhook URL";
        console.error(`[discord] webhook: ${msg}`);
      }
    } else {
      console.error("[discord] webhook: none (set DISCORD_WEBHOOK_URL in ~/.secrets/discord.env)");
    }

    // Send session start embed
    if (rateLimiter) {
      rateLimiter.enqueue(sessionStartEmbed(pluginCtx.profile, pluginCtx.cwd));
    }

    // ── Response capture ──
    responseCapture = new ResponseCapture(pluginCtx.bus);

    // ── Inbound setup (bot) ──
    if (secrets.botToken && channelId) {
      try {
        const { DiscordBot } = await import("../discord/bot.js");
        bot = new DiscordBot({
          token: secrets.botToken,
          channelId,
          bus: pluginCtx.bus,
          write: (data: string) => pluginCtx.write(data),
          responseCapture,
        });
        await bot.start();
        console.error("[discord] bot: configured");
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "bot init failed";
        console.error(`[discord] bot: ${msg}`);
        bot = null;
      }
    } else {
      if (!secrets.botToken) console.error("[discord] bot: none (set DISCORD_BOT_TOKEN in ~/.secrets/discord.env)");
      if (!channelId) console.error("[discord] bot: no channel (set DISCORD_CHANNEL_ID or use --discord-channel)");
    }
  },

  async destroy() {
    // Flush pending edits
    flushEditBatch();

    // Send session end embed
    if (rateLimiter) {
      rateLimiter.enqueue(sessionEndEmbed());
      await rateLimiter.flush();
    }

    // Cleanup
    if (bot) {
      await bot.stop();
      bot = null;
    }
    if (responseCapture) {
      responseCapture.destroy();
      responseCapture = null;
    }

    webhook = null;
    rateLimiter = null;
    ctx = null;
    editBatch = { files: [], timer: null };
  },
};

export default plugin;
