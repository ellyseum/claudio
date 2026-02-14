import type { PaneState } from "../types.js";
import { state } from "../state/app-state.js";
import { setPaneStatus } from "../panes/pane-manager.js";

/** Build the WS protocol prefix from current page location. */
function wsProto(): string {
  return location.protocol === "https:" ? "wss:" : "ws:";
}

/**
 * Connect a terminal WebSocket with auto-reconnect.
 * Returns the initial WebSocket instance.
 */
export function connectTerminalWs(
  paneId: number,
  sessionId: string,
  term: import("@xterm/xterm").Terminal,
  fitAddon: import("@xterm/addon-fit").FitAddon,
  el: HTMLElement,
): WebSocket {
  let sessionExited = false;

  function doConnect(): WebSocket {
    const ws = new WebSocket(
      wsProto() + "//" + location.host + "/ws/terminal/" + encodeURIComponent(sessionId) + "?token=" + state.token,
    );
    const pane = state.panes.get(paneId);
    if (pane) pane.ws = ws;

    ws.onopen = () => {
      setPaneStatus(paneId, "connected");
      fitAddon.fit();
      const dims = fitAddon.proposeDimensions();
      if (dims) ws.send(JSON.stringify({ type: "resize", cols: dims.cols, rows: dims.rows }));
    };

    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "output" || msg.type === "scrollback") {
          term.write(msg.data);
        } else if (msg.type === "session-exit") {
          sessionExited = true;
          el.classList.add("exited");
          setPaneStatus(paneId, "exited");
          term.write("\r\n\x1b[2m[Session exited with code " + msg.code + "]\x1b[0m\r\n");
        }
      } catch {
        // ignore malformed
      }
    };

    ws.onclose = () => {
      if (!state.panes.has(paneId) || sessionExited) {
        if (state.panes.has(paneId)) setPaneStatus(paneId, "disconnected");
        return;
      }
      setPaneStatus(paneId, "disconnected");
      term.write("\r\n\x1b[2m[Connection lost — reconnecting...]\x1b[0m\r\n");
      setTimeout(() => {
        if (state.panes.has(paneId) && !sessionExited) doConnect();
      }, 3000);
    };

    return ws;
  }

  return doConnect();
}

/**
 * Connect a Claudio REPL WebSocket with auto-reconnect.
 */
export function connectClaudioWs(
  paneId: number,
  term: import("@xterm/xterm").Terminal,
  fitAddon: import("@xterm/addon-fit").FitAddon,
): WebSocket {
  function doConnect(): WebSocket {
    const ws = new WebSocket(
      wsProto() + "//" + location.host + "/ws/claudio?token=" + state.token,
    );
    const pane = state.panes.get(paneId);
    if (pane) pane.ws = ws;

    ws.onopen = () => {
      setPaneStatus(paneId, "connected");
      fitAddon.fit();
      const dims = fitAddon.proposeDimensions();
      if (dims) ws.send(JSON.stringify({ type: "resize", cols: dims.cols, rows: dims.rows }));
    };

    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (msg.type === "output") {
          term.write(msg.data);
        }
      } catch {
        // ignore malformed
      }
    };

    ws.onclose = () => {
      if (!state.panes.has(paneId)) return;
      setPaneStatus(paneId, "disconnected");
      term.write("\r\n\x1b[2m[Connection lost — reconnecting...]\x1b[0m\r\n");
      setTimeout(() => {
        if (state.panes.has(paneId)) doConnect();
      }, 3000);
    };

    return ws;
  }

  return doConnect();
}
