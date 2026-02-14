import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { state } from "../src/state/app-state.js";
import { playTone, soundSuccess, soundError, soundAttention, soundSessionExit } from "../src/notifications/sounds.js";

// Mock AudioContext
class MockOscillator {
  type = "sine";
  frequency = { value: 440 };
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class MockGain {
  gain = { value: 1, exponentialRampToValueAtTime: vi.fn() };
  connect = vi.fn();
}

class MockAudioContext {
  state = "running";
  currentTime = 0;
  destination = {};
  createOscillator = vi.fn(() => new MockOscillator());
  createGain = vi.fn(() => new MockGain());
  resume = vi.fn();
}

describe("sounds", () => {
  beforeEach(() => {
    state.isMuted = false;
    state.audioCtx = null;
    (window as any).AudioContext = MockAudioContext;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("playTone creates oscillator and gain node", () => {
    playTone(440, 0.1);
    expect(state.audioCtx).toBeInstanceOf(MockAudioContext);
  });

  it("playTone does nothing when muted", () => {
    state.isMuted = true;
    playTone(440, 0.1);
    expect(state.audioCtx).toBeNull(); // AudioContext never created
  });

  it("soundSuccess plays two tones", () => {
    vi.useFakeTimers();
    soundSuccess();
    expect(state.audioCtx).not.toBeNull();
    const ctx = state.audioCtx as unknown as MockAudioContext;
    expect(ctx.createOscillator).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
  });

  it("soundError plays one tone", () => {
    soundError();
    const ctx = state.audioCtx as unknown as MockAudioContext;
    expect(ctx.createOscillator).toHaveBeenCalledTimes(1);
  });

  it("soundAttention plays one tone", () => {
    soundAttention();
    const ctx = state.audioCtx as unknown as MockAudioContext;
    expect(ctx.createOscillator).toHaveBeenCalledTimes(1);
  });

  it("soundSessionExit plays two tones", () => {
    vi.useFakeTimers();
    soundSessionExit();
    const ctx = state.audioCtx as unknown as MockAudioContext;
    expect(ctx.createOscillator).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(120);
    expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
  });

  it("resumes suspended AudioContext", () => {
    const ctx = new MockAudioContext();
    ctx.state = "suspended";
    state.audioCtx = ctx as any;
    playTone(440, 0.1);
    expect(ctx.resume).toHaveBeenCalled();
  });
});
