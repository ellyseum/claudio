/**
 * Claudio plugin interface — first-class CLI citizens that own
 * subcommands, flags, keybindings, and I/O hooks.
 */

import type { EventBus } from "./event-bus.js";

export interface ClaudioPlugin {
  name: string;
  description: string;

  /** Ordering constraints for init/pipeline execution */
  order?: PluginOrder;

  /** Subcommands this plugin handles (e.g. "ralph", "last") */
  subcommands?: Record<string, SubcommandDef>;

  /** CLI flags this plugin claims */
  flags?: FlagDef[];

  /** Keybindings this plugin handles (raw stdin bytes) */
  keybindings?: KeybindingDef[];

  /** Called after all plugins are loaded, before PTY spawn */
  init?(ctx: PluginContext): Promise<void>;

  /** Called on exit — reverse order from init */
  destroy?(): Promise<void>;

  /** Stdin pipeline: return data to pass through, or null to consume */
  onStdin?(data: string): string | null;

  /** Stdout observer: called on every PTY output chunk (can't modify stream) */
  onStdout?(data: string): void;

  /** Bridge hook handlers keyed by event name */
  bridgeHandlers?: Record<string, BridgeHandler>;
}

export interface SubcommandDef {
  description: string;
  usage?: string;
  /** Return void to exit, or string[] to rewrite args and fall through */
  handler(args: string[], ctx: PluginContext): Promise<string[] | void>;
}

export interface FlagDef {
  name: string;
  description: string;
  type: "boolean" | "string" | "number";
  default?: unknown;
}

export interface KeybindingDef {
  /** Raw byte sequence (e.g. "\x12" for Ctrl+R) */
  key: string;
  /** Human-readable label (e.g. "Ctrl+R") */
  label: string;
  description: string;
  handler(): void;
}

export interface PluginContext {
  /** Inject data into PTY stdin (late-bound — only valid after PTY spawn) */
  write(data: string): void;
  profile: string;
  pid: number;
  cwd: string;
  bus: EventBus;
  /** This plugin's parsed flag values */
  flags: Record<string, unknown>;
  /** Full original args (after subcommand rewriting) */
  args: string[];
}

export interface PluginOrder {
  /** Lower = earlier. Default 0. Range: -100 to 100. */
  priority?: number;
  /** Must come after these plugins (hard dep) */
  after?: string[];
  /** Must come before these plugins */
  before?: string[];
}

export type BridgeHandler = (req: {
  event: string;
  tool?: string;
  input?: string;
}) => Promise<{ exitCode: number; output?: string }>;
