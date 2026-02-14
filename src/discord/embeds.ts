/**
 * Discord embed formatters for Claudio session events.
 *
 * Each function returns a Discord embed object ready for the webhook API.
 * Colors follow a semantic palette:
 *   green  = lifecycle start
 *   blue   = tool activity
 *   purple = git operations
 *   red    = errors
 *   gray   = lifecycle end
 *   gold   = chat relay
 */

import type { DiscordEmbed } from "./rate-limiter.js";

// Color palette (decimal, not hex — Discord API uses decimal)
const COLOR = {
  green: 0x2ecc71,
  blue: 0x3498db,
  purple: 0x9b59b6,
  red: 0xe74c3c,
  gray: 0x95a5a6,
  gold: 0xf1c40f,
  orange: 0xe67e22,
} as const;

/** Truncate text to max length, adding ellipsis if needed */
function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "\u2026";
}

export function sessionStartEmbed(profile: string, cwd: string): DiscordEmbed {
  return {
    title: "Session Started",
    color: COLOR.green,
    fields: [
      { name: "Profile", value: profile, inline: true },
      { name: "Directory", value: truncate(cwd, 100), inline: true },
    ],
    timestamp: new Date().toISOString(),
  };
}

export function toolCallEmbed(tool: string, summary: string): DiscordEmbed {
  return {
    title: `Tool: ${truncate(tool, 50)}`,
    description: truncate(summary, 200),
    color: COLOR.blue,
    timestamp: new Date().toISOString(),
  };
}

export function fileEditEmbed(count: number, files: string[]): DiscordEmbed {
  const preview = files.slice(0, 5).map(f => `\`${truncate(f, 80)}\``).join("\n");
  const extra = count > 5 ? `\n+${count - 5} more` : "";
  return {
    title: `Edited ${count} file${count === 1 ? "" : "s"}`,
    description: truncate(preview + extra, 200),
    color: COLOR.blue,
    timestamp: new Date().toISOString(),
  };
}

export function gitCommitEmbed(message: string): DiscordEmbed {
  return {
    title: "Git Commit",
    description: truncate(message, 200),
    color: COLOR.purple,
    timestamp: new Date().toISOString(),
  };
}

export function errorEmbed(message: string): DiscordEmbed {
  return {
    title: "Error",
    description: truncate(message, 200),
    color: COLOR.red,
    timestamp: new Date().toISOString(),
  };
}

export function sessionEndEmbed(): DiscordEmbed {
  return {
    title: "Session Ended",
    color: COLOR.gray,
    timestamp: new Date().toISOString(),
  };
}

export function chatReplyEmbed(text: string): DiscordEmbed {
  return {
    description: truncate(text, 1900),
    color: COLOR.gold,
    timestamp: new Date().toISOString(),
  };
}

export function carapaceWarnEmbed(): DiscordEmbed {
  return {
    title: "Security Warning",
    description: "Message was flagged by security scan but allowed through.",
    color: COLOR.orange,
    timestamp: new Date().toISOString(),
  };
}

export function carapaceBlockEmbed(): DiscordEmbed {
  return {
    title: "Message Blocked",
    description: "Message was blocked by security filter.",
    color: COLOR.red,
    timestamp: new Date().toISOString(),
  };
}

export function statusEmbed(model: string, mode: string, activity: string | null): DiscordEmbed {
  const fields = [
    { name: "Model", value: model || "unknown", inline: true },
    { name: "Mode", value: mode || "default", inline: true },
  ];
  if (activity) {
    fields.push({ name: "Activity", value: truncate(activity, 100), inline: true });
  }
  return {
    title: "Session Status",
    color: COLOR.blue,
    fields,
    timestamp: new Date().toISOString(),
  };
}
