"use client";

/**
 * Tiny promise wrapper over IndexedDB for the courier app.
 * - `outbox`: ordered queue (autoIncrement `seq`) of actions and GPS points waiting to be sent.
 * - `kv`: cached server state, notices, settings — so the app works after a reload without network.
 */
export type OutboxItem =
  | { seq?: number; type: "action"; courierId?: number; id: string; orderId: string; kind: "pickup" | "deliver"; clientAt: string; photo?: Blob | null; attempts: number; lastError?: string }
  | { seq?: number; type: "track"; courierId?: number; lat: number; lng: number; at: string };

const DB_NAME = "delivery-courier";
let dbp: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("outbox")) db.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
        if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "k" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(store, mode);
        const req = fn(t.objectStore(store));
        t.oncomplete = () => resolve(req.result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }),
  );
}

export const outbox = {
  add: (item: OutboxItem) => tx<IDBValidKey>("outbox", "readwrite", (s) => s.add(item)),
  all: () => tx<OutboxItem[]>("outbox", "readonly", (s) => s.getAll() as IDBRequest<OutboxItem[]>),
  remove: (seq: number) => tx<undefined>("outbox", "readwrite", (s) => s.delete(seq) as IDBRequest<undefined>),
  removeMany: async (seqs: number[]) => {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction("outbox", "readwrite");
      const s = t.objectStore("outbox");
      seqs.forEach((q) => s.delete(q));
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
  },
  put: (item: OutboxItem) => tx<IDBValidKey>("outbox", "readwrite", (s) => s.put(item)),
};

export const kv = {
  get: async <T,>(k: string): Promise<T | undefined> => {
    const r = await tx<{ k: string; v: T } | undefined>("kv", "readonly", (s) => s.get(k) as IDBRequest<{ k: string; v: T } | undefined>);
    return r?.v;
  },
  set: <T,>(k: string, v: T) => tx<IDBValidKey>("kv", "readwrite", (s) => s.put({ k, v })),
};
