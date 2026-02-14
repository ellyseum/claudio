/**
 * Discord bot — inbound Gateway client with command handler.
 *
 * SECURITY: Every inbound message with user-controlled text passes through
 * Carapace scan() before reaching Claude's PTY. Fail closed — if Carapace
 * is not installed, ALL inbound text is refused.
 *
 * discord.js is an optional dep. If not installed, init() logs a warning
 * and the bot simply doesn't start (outbound webhook still works).
 *
 * Types: discord.js Message has a private constructor, so InstanceType<>
 * doesn't work. We use DiscordMessage interface for the subset we need.
 */

import type { EventBus } from "../event-bus.js";
import type { DiscordEmbed } from "./rate-limiter.js";
import type { ResponseCapture, ReplyTarget } from "./response-capture.js";
import {
  statusEmbed,
  carapaceWarnEmbed,
  carapaceBlockEmbed,
} from "./embeds.js";

// Minimal interface for the discord.js Message subset we use
interface DiscordMessage {
  author: { bot: boolean };
  content: string;
  channelId: string;
  reply(opts: { embeds: unknown[] }): Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DiscordClient = any;

// Lazy-loaded references
let carapaceScan: ((text: string) => { action: string }) | null = null;
let carapaceAvailable = false;

/** Strip control characters except \n and \t (prevent PTY escape injection) */
function stripControl(text: string): string {
  return text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
}

/** Validate snowflake ID (17-19 digits) */
function isSnowflake(id: string): boolean {
  return /^\d{17,19}$/.test(id);
}

const MODEL_ALLOWLIST = new Set(["opus", "sonnet", "haiku"]);
const MODE_ALLOWLIST = new Set(["default", "accept-edits", "bypass", "plan"]);

export interface BotConfig {
  token: string;
  channelId: string;
  bus: EventBus;
  write: (data: string) => void;
  responseCapture: ResponseCapture;
}

export class DiscordBot {
  private client: DiscordClient = null;
  private config: BotConfig;
  private ready = false;

  constructor(config: BotConfig) {
    if (!isSnowflake(config.channelId)) {
      throw new Error("Invalid Discord channel ID — must be 17-19 digit snowflake");
    }
    this.config = config;
  }

  async start(): Promise<void> {
    // Try to load discord.js
    let discordJs;
    try {
      discordJs = await import("discord.js");
    } catch {
      console.error("[discord] discord.js not installed — inbound relay disabled. Install: pnpm add discord.js");
      return;
    }

    // Try to load carapace
    try {
      const carapace = await import("@honeybee-ai/carapace") as { scan: (text: string) => { action: string } };
      carapaceScan = carapace.scan;
      carapaceAvailable = true;
    } catch {
      console.error("[discord] @honeybee-ai/carapace not installed — ALL inbound text will be refused (fail closed)");
      carapaceAvailable = false;
    }

    const { Client, GatewayIntentBits } = discordJs;
    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
      ],
    });

    this.client.on("clientReady", () => {
      this.ready = true;
      console.error("[discord] bot connected");
    });

    this.client.on("messageCreate", (msg: DiscordMessage) => this.onMessage(msg));

    try {
      await this.client.login(this.config.token);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "unknown error";
      console.error(`[discord] bot login failed: ${message}`);
      this.client = null;
    }
  }

  async stop(): Promise<void> {
    if (this.client) {
      this.client.destroy();
      this.client = null;
      this.ready = false;
    }
  }

  /** Send embeds to the configured channel */
  async sendToChannel(embeds: DiscordEmbed[]): Promise<void> {
    if (!this.client || !this.ready) return;
    try {
      const channel = await this.client.channels.fetch(this.config.channelId);
      if (channel && "send" in channel) {
        await channel.send({ embeds });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "unknown error";
      console.error(`[discord] channel send failed: ${message}`);
    }
  }

  // ── Message handler ──────────────────────────────────────────────

  private async onMessage(msg: DiscordMessage): Promise<void> {
    // Ignore own messages
    if (msg.author.bot) return;

    const content = msg.content.trim();
    if (!content) return;

    // Commands (prefix !)
    if (content.startsWith("!")) {
      await this.handleCommand(msg, content);
      return;
    }

    // Chat relay — only in the configured channel
    if (msg.channelId !== this.config.channelId) return;

    await this.handleChatRelay(msg, content);
  }

  private async handleCommand(msg: DiscordMessage, content: string): Promise<void> {
    const parts = content.slice(1).split(/\s+/);
    const cmd = parts[0]?.toLowerCase();
    const args = parts.slice(1).join(" ");

    switch (cmd) {
      case "status": {
        // No user-controlled text — skip scan
        const model = this.config.bus.get("session.model") as string || "unknown";
        const mode = this.config.bus.get("session.mode") as string || "default";
        const activity = this.config.bus.get("session.activity") as { label: string } | null;
        await this.reply(msg, [statusEmbed(model, mode, activity?.label ?? null)]);
        break;
      }

      case "pause":
        // No user-controlled text — skip scan
        this.config.bus.emit("ralph.command", "off");
        await this.reply(msg, [{ description: "Ralph paused", color: 0xe67e22 }]);
        break;

      case "resume":
        // No user-controlled text — skip scan
        this.config.bus.emit("ralph.command", "on");
        await this.reply(msg, [{ description: "Ralph resumed", color: 0x2ecc71 }]);
        break;

      case "model": {
        const model = args.toLowerCase().trim();
        if (!MODEL_ALLOWLIST.has(model)) {
          await this.reply(msg, [{ description: `Invalid model. Choose: ${[...MODEL_ALLOWLIST].join(", ")}`, color: 0xe74c3c }]);
          return;
        }
        // Validated against allowlist — no scan needed
        this.config.bus.emit("recipe.run", { name: "model", args: [model] });
        await this.reply(msg, [{ description: `Switching to ${model}`, color: 0x3498db }]);
        break;
      }

      case "mode": {
        const mode = args.toLowerCase().trim();
        if (!MODE_ALLOWLIST.has(mode)) {
          await this.reply(msg, [{ description: `Invalid mode. Choose: ${[...MODE_ALLOWLIST].join(", ")}`, color: 0xe74c3c }]);
          return;
        }
        // Validated against allowlist — no scan needed
        this.config.bus.emit("recipe.run", { name: "mode", args: [mode] });
        await this.reply(msg, [{ description: `Switching to ${mode}`, color: 0x3498db }]);
        break;
      }

      case "say": {
        if (!args) {
          await this.reply(msg, [{ description: "Usage: `!say <text>`", color: 0x95a5a6 }]);
          return;
        }
        // User-controlled text — MUST scan
        const scanResult = await this.scanInbound(args);
        if (!scanResult) {
          await this.reply(msg, [carapaceBlockEmbed()]);
          return;
        }
        if (scanResult.warned) {
          await this.reply(msg, [carapaceWarnEmbed()]);
        }

        const cleaned = stripControl(scanResult.text);
        this.config.write(cleaned + "\r");
        this.config.bus.emit("discord.prompt", { source: "command", text: cleaned });

        // Start response capture
        this.config.responseCapture.startCapture(this.makeReplyTarget(msg));
        break;
      }

      default:
        await this.reply(msg, [{ description: `Unknown command: \`!${cmd}\`\nAvailable: !status, !say, !pause, !resume, !model, !mode`, color: 0x95a5a6 }]);
    }
  }

  private async handleChatRelay(msg: DiscordMessage, content: string): Promise<void> {
    // User-controlled text — MUST scan
    const scanResult = await this.scanInbound(content);
    if (!scanResult) {
      await this.reply(msg, [carapaceBlockEmbed()]);
      return;
    }
    if (scanResult.warned) {
      await this.reply(msg, [carapaceWarnEmbed()]);
    }

    const cleaned = stripControl(scanResult.text);
    this.config.write(cleaned + "\r");
    this.config.bus.emit("discord.prompt", { source: "relay", text: cleaned });

    // Start response capture
    this.config.responseCapture.startCapture(this.makeReplyTarget(msg));
  }

  // ── Carapace scanning ────────────────────────────────────────────

  /**
   * Scan inbound text through Carapace.
   * Returns null if blocked (or carapace unavailable — fail closed).
   * Returns { text, warned } if allowed.
   */
  private async scanInbound(text: string): Promise<{ text: string; warned: boolean } | null> {
    if (!carapaceAvailable || !carapaceScan) {
      // Fail closed — no carapace = no inbound
      return null;
    }

    try {
      const result = carapaceScan(text);
      if (result.action === "BLOCK") return null;
      return { text, warned: result.action === "WARN" };
    } catch {
      // Scan error — fail closed
      return null;
    }
  }

  // ── Helpers ──────────────────────────────────────────────────────

  private makeReplyTarget(msg: DiscordMessage): ReplyTarget {
    return {
      async reply(embeds: DiscordEmbed[]): Promise<void> {
        try {
          await msg.reply({ embeds });
        } catch {
          // Fire-and-forget
        }
      },
    };
  }

  private async reply(msg: DiscordMessage, embeds: DiscordEmbed[]): Promise<void> {
    try {
      await msg.reply({ embeds });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "unknown error";
      console.error(`[discord] reply failed: ${message}`);
    }
  }
}
