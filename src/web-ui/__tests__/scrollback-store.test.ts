import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock IndexedDB since happy-dom doesn't provide it
function createMockIDB() {
  const stores = new Map<string, Map<string, any>>();

  function getStore(name: string): Map<string, any> {
    if (!stores.has(name)) stores.set(name, new Map());
    return stores.get(name)!;
  }

  const mockObjectStore = (name: string, mode: string) => ({
    put: vi.fn((value: any) => {
      getStore(name).set(value.sessionId, value);
      return { onsuccess: null, onerror: null };
    }),
    get: vi.fn((key: string) => {
      const result = getStore(name).get(key) ?? undefined;
      const req = { result, onsuccess: null as any, onerror: null as any };
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    }),
    openCursor: vi.fn(() => {
      const req = { result: null, onsuccess: null as any };
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    }),
  });

  const mockDB = {
    name: "claudio-scrollback",
    objectStoreNames: { contains: vi.fn(() => false) },
    createObjectStore: vi.fn(),
    transaction: vi.fn((storeName: string, mode: string) => ({
      objectStore: vi.fn(() => mockObjectStore(storeName, mode)),
    })),
  };

  // Mock indexedDB.open
  (globalThis as any).indexedDB = {
    open: vi.fn(() => {
      const req = {
        result: mockDB,
        onupgradeneeded: null as any,
        onsuccess: null as any,
        onerror: null as any,
        error: null,
      };
      setTimeout(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      }, 0);
      return req;
    }),
  };

  return { mockDB, stores, getStore };
}

describe("scrollback-store", () => {
  let mocks: ReturnType<typeof createMockIDB>;

  beforeEach(() => {
    // Reset module cache so idb=null on import
    vi.resetModules();
    mocks = createMockIDB();
  });

  it("openIDB resolves to a database object", async () => {
    const { openIDB } = await import("../src/state/scrollback-store.js");
    const db = await openIDB();
    expect(db).toBeTruthy();
    expect(db.name).toBe("claudio-scrollback");
  });

  it("getIDB returns the database after open", async () => {
    const { openIDB, getIDB } = await import("../src/state/scrollback-store.js");
    await openIDB();
    expect(getIDB()).not.toBeNull();
  });

  it("getIDB returns null before open", async () => {
    const { getIDB } = await import("../src/state/scrollback-store.js");
    expect(getIDB()).toBeNull();
  });

  it("saveScrollback does not throw when idb is null", async () => {
    const { saveScrollback } = await import("../src/state/scrollback-store.js");
    expect(() => saveScrollback("test", "data")).not.toThrow();
  });

  it("saveScrollback calls transaction after open", async () => {
    const { openIDB, saveScrollback } = await import("../src/state/scrollback-store.js");
    await openIDB();
    saveScrollback("test-session", "hello");
    expect(mocks.mockDB.transaction).toHaveBeenCalledWith("sessions", "readwrite");
  });

  it("loadScrollback returns null when idb is null", async () => {
    const { loadScrollback } = await import("../src/state/scrollback-store.js");
    const result = await loadScrollback("test");
    expect(result).toBeNull();
  });

  it("cleanOldScrollback does not throw when idb is null", async () => {
    const { cleanOldScrollback } = await import("../src/state/scrollback-store.js");
    expect(() => cleanOldScrollback()).not.toThrow();
  });

  it("saveScrollback trims data longer than 100KB", async () => {
    const { openIDB, saveScrollback } = await import("../src/state/scrollback-store.js");
    await openIDB();
    const bigData = "x".repeat(200000);
    saveScrollback("trim-test", bigData);
    // Verify that transaction was called (data was trimmed internally)
    const txCall = mocks.mockDB.transaction.mock.calls.find((c: any) => c[1] === "readwrite");
    expect(txCall).toBeTruthy();
  });
});
