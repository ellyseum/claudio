/**
 * TUI Sequences — empirical catalog of Claude Code's terminal control sequences.
 *
 * These are discovered via --tui-capture sessions and analyzed with
 * scripts/analyze-captures.mjs. Update this file as new patterns are found.
 *
 * Claude Code uses Ink.js (React for CLI) with custom ANSI rendering.
 * Interactive elements (model picker, mode selector) use inverse video
 * for selection state.
 */

export const TUI = {
  /** Raw byte sequences to send to PTY */
  keys: {
    arrowDown: "\x1b[B",
    arrowUp: "\x1b[A",
    arrowRight: "\x1b[C",
    arrowLeft: "\x1b[D",
    enter: "\r",
    escape: "\x1b",
    shiftTab: "\x1b[Z",
    ctrlU: "\x15",
    ctrlC: "\x03",
    ctrlK: "\x0b",
    tab: "\t",
    backspace: "\x7f",
  },

  /** Patterns to match against ANSI output */
  patterns: {
    /** Inverse video selection: \x1b[7m...text...\x1b[27m */
    selectedItem: /\x1b\[7m(.+?)\x1b\[(?:27m|0m)/,

    /** Model name in output (Opus, Sonnet, Haiku with version) */
    modelName: /(?:claude-)?(?:opus|sonnet|haiku)[\s-][\d.]+/i,

    /** Model picker visible (slash command echo or Ctrl+K menu) */
    modelPickerOpen: /(?:Select a model|Model:)/i,

    /** Thinking level indicator */
    thinkingLevel: /thinking:\s*(\d+|off|extended)/i,

    /** Permission mode glyphs on mode line */
    modeBypass: /\u23F5\u23F5\s+bypass/,
    modePlan: /\u23F8.*plan/,
    modeAcceptEdits: /\u23F5\s+accept/,
    modeDefault: /\u23F5\s+default/,

    /** Prompt ready — cursor waiting for input */
    promptReady: /\u276F\s*$/m,

    /** Spinner active (Claude is working) */
    spinnerActive: /[\u2722\u2736\u273D\u273B\u2726\u2727\u2723\u280B\u2819\u2839\u2838\u283C\u2834\u2826\u2827\u2807\u280F\u28BE\u28BD\u28BB\u28BF\u28FF\u28DF\u28EF\u28F7]\s+/,

    /** Result line (completion) */
    resultDone: /\u23BF\s+Done\s*\(/,

    /** Blocking prompts */
    toolApproval: /(?:Allow|Approve).*\?\s*\(?[yYnN]/,
    planApproval: /plan\b.*\bapprove|exit plan mode|ExitPlanMode/i,
    confirmPrompt: /Do you want to proceed|Are you sure|Continue\?/i,
  },

  /** Model name normalization (what the user says → what Claude TUI shows) */
  modelAliases: new Map<string, string[]>([
    ["opus", ["opus", "claude-opus"]],
    ["sonnet", ["sonnet", "claude-sonnet"]],
    ["haiku", ["haiku", "claude-haiku"]],
  ]),

  /** Permission modes in Shift+Tab cycle order */
  modeCycle: ["default", "accept-edits", "bypass", "plan"] as const,
} as const;
