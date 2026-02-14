import { state } from "../state/app-state.js";
import { playTone } from "../notifications/sounds.js";

export function toggleMute(): void {
  state.isMuted = !state.isMuted;
  localStorage.setItem("claudio-muted", state.isMuted ? "true" : "false");
  updateMuteButton();
  if (!state.isMuted) playTone(880, 0.08, "sine", 0.06);
}

export function updateMuteButton(): void {
  const btn = document.getElementById("mute-btn");
  if (!btn) return;
  btn.textContent = state.isMuted ? "\u{1F507}" : "\u{1F50A}";
  btn.classList.toggle("muted", state.isMuted);
  btn.title = state.isMuted ? "Unmute sounds & notifications" : "Mute sounds & notifications";
}
