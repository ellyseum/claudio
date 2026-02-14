const IDB_NAME = "claudio-scrollback";
const IDB_STORE = "sessions";

let idb: IDBDatabase | null = null;

/** Open (or create) the IndexedDB for scrollback storage. */
export function openIDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: "sessionId" });
      }
    };
    req.onsuccess = () => {
      idb = req.result;
      resolve(idb);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Save terminal scrollback (trimmed to 100KB). */
export function saveScrollback(sessionId: string, data: string): void {
  if (!idb) return;
  try {
    const tx = idb.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    const trimmed = data.length > 102400 ? data.slice(-102400) : data;
    store.put({ sessionId, data: trimmed, ts: Date.now() });
  } catch {
    // IDB error — silent
  }
}

/** Load scrollback for a session. */
export function loadScrollback(sessionId: string): Promise<string | null> {
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const tx = idb!.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(sessionId);
      req.onsuccess = () => resolve(req.result ? req.result.data : null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Delete scrollback entries older than 7 days. */
export function cleanOldScrollback(): void {
  if (!idb) return;
  const cutoff = Date.now() - 7 * 86400000;
  try {
    const tx = idb.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    const req = store.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      if (cursor.value.ts < cutoff) cursor.delete();
      cursor.continue();
    };
  } catch {
    // IDB error — silent
  }
}

/** Get the IDB instance (for testing). */
export function getIDB(): IDBDatabase | null {
  return idb;
}
