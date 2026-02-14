import { state } from "../state/app-state.js";

function getAudioCtx(): AudioContext | null {
  if (!state.audioCtx) {
    try {
      state.audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
    } catch {
      return null;
    }
  }
  if (state.audioCtx.state === "suspended") state.audioCtx.resume();
  return state.audioCtx;
}

export function playTone(freq: number, duration: number, type: OscillatorType = "sine", gain = 0.12): void {
  if (state.isMuted) return;
  const ctx = getAudioCtx();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const vol = ctx.createGain();
  osc.type = type;
  osc.frequency.value = freq;
  vol.gain.value = gain;
  vol.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + duration);
  osc.connect(vol);
  vol.connect(ctx.destination);
  osc.start(ctx.currentTime);
  osc.stop(ctx.currentTime + duration);
}

export function soundSuccess(): void {
  playTone(523, 0.12, "sine", 0.1);
  setTimeout(() => playTone(659, 0.15, "sine", 0.1), 120);
}

export function soundError(): void {
  playTone(200, 0.25, "square", 0.08);
}

export function soundAttention(): void {
  playTone(880, 0.15, "sine", 0.12);
}

export function soundSessionExit(): void {
  playTone(659, 0.12, "sine", 0.1);
  setTimeout(() => playTone(523, 0.15, "sine", 0.1), 120);
}
