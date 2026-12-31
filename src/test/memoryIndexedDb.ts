// The part of IndexedDB that DarkSlide uses, kept in memory: jsdom has none.
// Stores one `keyPath` per object store, clones what it keeps, answers later
// and rolls a failed transaction back, like the real one.

type Rows = Map<string, unknown>;
interface Database { version: number; stores: Map<string, { keyPath: string; rows: Rows }> }

export interface MemoryIndexedDb {
  /** Makes every write fail, as on a full disk. */
  failWrites: boolean;
  open: (name: string, version: number) => unknown;
}

export function createMemoryIndexedDb(): MemoryIndexedDb {
  const databases = new Map<string, Database>();
  const api: MemoryIndexedDb = {
    failWrites: false,
    open(name, version) {
      const request: Record<string, unknown> & { result?: unknown; error?: unknown } = {};
      const fire = (event: string) => (request[event] as (() => void) | undefined)?.();
      queueMicrotask(() => {
        const known = databases.get(name);
        if (known && known.version > version) {
          request.error = new DOMException('The requested version is less than the existing version.', 'VersionError');
          fire('onerror');
          return;
        }
        const database = known ?? { version: 0, stores: new Map() };
        databases.set(name, database);
        request.result = connect(database);
        if (database.version < version) {
          database.version = version;
          fire('onupgradeneeded');
        }
        fire('onsuccess');
      });
      return request;
    },
  };

  function connect(database: Database) {
    return {
      objectStoreNames: { contains: (store: string) => database.stores.has(store) },
      createObjectStore: (store: string, { keyPath }: { keyPath: string }) => { database.stores.set(store, { keyPath, rows: new Map() }); },
      transaction: () => transact(database),
      close: () => undefined,
    };
  }

  function transact(database: Database) {
    const before = new Map(Array.from(database.stores, ([name, { rows }]) => [name, new Map(rows)]));
    const transaction: Record<string, unknown> = { error: null };
    const steps: Array<() => void> = [];
    let failed = false;
    const run = () => {
      const step = steps.shift();
      if (step && !failed) {
        step();
        queueMicrotask(run);
      } else if (failed) {
        database.stores.forEach((store, name) => { store.rows = before.get(name) ?? new Map(); });
        (transaction.onabort as (() => void) | undefined)?.();
      } else (transaction.oncomplete as (() => void) | undefined)?.();
    };
    queueMicrotask(run);
    const ask = (writes: boolean, answer: () => unknown) => {
      const request: Record<string, unknown> = {};
      steps.push(() => {
        if (writes && api.failWrites) {
          failed = true;
          transaction.error = new DOMException('The disk is full.', 'QuotaExceededError');
          return;
        }
        request.result = answer();
        (request.onsuccess as (() => void) | undefined)?.();
      });
      return request;
    };
    transaction.objectStore = (name: string) => {
      const store = database.stores.get(name)!;
      return {
        get: (key: string) => ask(false, () => structuredClone(store.rows.get(key))),
        getAll: () => ask(false, () => structuredClone([...store.rows.values()])),
        put: (value: Record<string, unknown>) => {
          const kept = structuredClone(value);
          return ask(true, () => { store.rows.set(String(kept[store.keyPath]), kept); });
        },
        delete: (key: string) => ask(true, () => { store.rows.delete(key); }),
        clear: () => ask(true, () => { store.rows.clear(); }),
        count: () => ask(false, () => store.rows.size),
      };
    };
    return transaction;
  }
  return api;
}
