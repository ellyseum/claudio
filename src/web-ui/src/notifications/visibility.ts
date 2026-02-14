import { state, hasActiveSession } from "../state/app-state.js";
import { clearUnread } from "./notifications.js";

/** Acquire screen wake lock (prevents display sleep on mobile). */
export async function acquireWakeLock(): Promise<void> {
  if (!("wakeLock" in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    // wake lock not available
  }
}

/** Release screen wake lock. */
export async function releaseWakeLock(): Promise<void> {
  if (state.wakeLock) {
    try {
      await state.wakeLock.release();
    } catch {
      // already released
    }
    state.wakeLock = null;
  }
}

/** Initialize visibility change listener. */
export function initVisibility(): void {
  document.addEventListener("visibilitychange", () => {
    state.isPageVisible = document.visibilityState === "visible";
    if (state.isPageVisible) {
      clearUnread();
      if (hasActiveSession()) acquireWakeLock();
    }
  });
}
