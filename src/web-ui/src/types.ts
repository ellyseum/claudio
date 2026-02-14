import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";

// ── Split tree ──────────────────────────────────────────────
export interface LeafNode {
  type: "terminal" | "claudio";
  paneId: number;
  element: HTMLElement;
}

export interface SplitNode {
  type: "split";
  direction: "horizontal" | "vertical";
  children: [TreeNode, TreeNode];
  element: HTMLElement;
}

export type TreeNode = LeafNode | SplitNode;

// ── Pane state ──────────────────────────────────────────────
export interface PaneState {
  term: Terminal;
  fitAddon: FitAddon;
  ws: WebSocket;
  el: HTMLElement;
  status: "connecting" | "connected" | "disconnected" | "exited";
  type: "terminal" | "claudio";
  sessionId?: string;
  resizeObserver: ResizeObserver;
}

// ── Session info ────────────────────────────────────────────
export interface SessionInfo {
  id: string;
  profile?: string;
  exited?: boolean;
  exitCode?: number;
}

// ── Layout persistence ──────────────────────────────────────
export interface SerializedLeaf {
  type: "terminal" | "claudio";
  sessionId?: string;
}

export interface SerializedSplit {
  type: "split";
  direction: "horizontal" | "vertical";
  sizes: [number, number];
  children: [SerializedLayout, SerializedLayout];
}

export type SerializedLayout = SerializedLeaf | SerializedSplit;

export interface SavedLayout {
  layout: SerializedLayout;
  focusedSession: string | null;
}

// ── Resume session ──────────────────────────────────────────
export interface ResumeSession {
  sessionId: string;
  slug?: string;
  title?: string;
  gitBranch?: string;
  lastActivity: number;
  messageCount: number;
  sizeBytes: number;
}

// ── WS message types ────────────────────────────────────────
export interface WsOutputMsg {
  type: "output" | "scrollback";
  data: string;
}

export interface WsSessionExitMsg {
  type: "session-exit";
  code: number;
}

export interface WsResizeMsg {
  type: "resize";
  cols: number;
  rows: number;
}

export interface WsInputMsg {
  type: "input";
  data: string;
}

export interface WsSessionsMsg {
  type: "sessions";
  list: SessionInfo[];
}

export interface WsHookMsg {
  type: "hook";
  event: string;
  tool?: string;
  session?: string;
}

export interface WsBusMsg {
  type: "bus";
  changes: Record<string, unknown>;
}

export interface WsSessionCreatedMsg {
  type: "session.created";
  id: string;
  profile: string;
}

export interface WsSessionExitedMsg {
  type: "session.exited";
  id: string;
  code: number;
}

export interface WsSessionSwitchedMsg {
  type: "session.switched";
  from: string;
  to: string;
}

export interface WsReloadMsg {
  type: "reload";
}

export type EventWsMsg =
  | WsSessionsMsg
  | WsHookMsg
  | WsBusMsg
  | WsSessionCreatedMsg
  | WsSessionExitedMsg
  | WsSessionSwitchedMsg
  | WsReloadMsg;
