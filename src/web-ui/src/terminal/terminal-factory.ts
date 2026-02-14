import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";

export interface TerminalTheme {
  background: string;
  foreground: string;
  cursor: string;
  selectionBackground: string;
}

const DEFAULT_THEME: TerminalTheme = {
  background: "#0d1117",
  foreground: "#c9d1d9",
  cursor: "#58a6ff",
  selectionBackground: "rgba(88,166,255,0.3)",
};

const CLAUDIO_THEME: TerminalTheme = {
  background: "#0a1218",
  foreground: "#c9d1d9",
  cursor: "#39c5cf",
  selectionBackground: "rgba(57,197,207,0.3)",
};

export function createTerminal(isClaudio = false): { term: Terminal; fitAddon: FitAddon } {
  const theme = isClaudio ? CLAUDIO_THEME : DEFAULT_THEME;
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: '"Cascadia Code", "Fira Code", "JetBrains Mono", Menlo, monospace',
    theme,
    allowProposedApi: true,
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  return { term, fitAddon };
}
