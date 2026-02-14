/**
 * Notification message formatters — templates for each channel.
 *
 * All formatters return { title, message } suitable for ntfy/SMS/voice.
 * Keep messages concise — SMS has char limits, voice reads aloud.
 */

export interface NotifyMessage {
  title: string;
  message: string;
}

/** Level 1: Tool call notification (push only) */
export function formatToolCall(tool: string, summary: string): NotifyMessage {
  return {
    title: `Tool: ${tool}`,
    message: summary.slice(0, 200),
  };
}

/** Level 2: Task complete / session idle */
export function formatIdle(idleSeconds: number): NotifyMessage {
  const mins = Math.round(idleSeconds / 60);
  return {
    title: "Session Idle",
    message: mins > 0 ? `Claude has been idle for ${mins} min` : "Claude is idle",
  };
}

/** Level 2: Task complete */
export function formatDone(summary: string): NotifyMessage {
  return {
    title: "Task Complete",
    message: summary.slice(0, 300),
  };
}

/** Level 3: Blocked — needs input */
export function formatBlocked(reason: string): NotifyMessage {
  return {
    title: "Needs Input",
    message: `Claude is blocked: ${reason.slice(0, 300)}`,
  };
}

/** Level 4: Error */
export function formatError(message: string): NotifyMessage {
  return {
    title: "Error",
    message: message.slice(0, 300),
  };
}

/** Level 5: Critical — phone call script */
export function formatCritical(reason: string): NotifyMessage {
  return {
    title: "CRITICAL",
    message: `Critical alert from Claudio: ${reason.slice(0, 500)}`,
  };
}

/** Summarize a tool call (file paths only, never content) */
export function summarizeTool(tool: string, args: Record<string, unknown>): string {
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
    case "Task":
      return typeof args.description === "string"
        ? args.description.slice(0, 200)
        : "subagent task";
    default:
      return tool;
  }
}
