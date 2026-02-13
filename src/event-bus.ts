/**
 * Simple event bus for inter-plugin communication.
 *
 * Plugins emit events and store key-value state on the bus.
 * Other plugins subscribe to events or read state — no direct coupling.
 */
export interface EventBus {
  emit(event: string, data?: unknown): void;
  on(event: string, cb: (data?: unknown) => void): void;
  off(event: string, cb: (data?: unknown) => void): void;
  /** Get a single value by key */
  get(key: string): unknown;
  /** Set a key-value pair (last write wins) */
  set(key: string, value: unknown): void;
  /** Get all entries whose key starts with prefix */
  getByPrefix(prefix: string): Map<string, unknown>;
}

export function createEventBus(): EventBus {
  const listeners = new Map<string, Set<(data?: unknown) => void>>();
  const state = new Map<string, unknown>();

  return {
    emit(event, data) {
      const cbs = listeners.get(event);
      if (cbs) for (const cb of cbs) cb(data);
    },
    on(event, cb) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(cb);
    },
    off(event, cb) {
      listeners.get(event)?.delete(cb);
    },
    get(key) {
      return state.get(key);
    },
    set(key, value) {
      state.set(key, value);
    },
    getByPrefix(prefix) {
      const result = new Map<string, unknown>();
      for (const [k, v] of state) {
        if (k.startsWith(prefix)) result.set(k, v);
      }
      return result;
    },
  };
}
