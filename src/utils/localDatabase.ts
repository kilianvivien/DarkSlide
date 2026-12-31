/** One IndexedDB database; each object store finds its records by `keyPath`. */
export interface LocalDatabase {
  name: string;
  stores: Record<string, string>;
}

/** Runs one transaction and returns what `run` asked for, once it is safely stored. */
export async function withDatabase<T>(
  { name, stores }: LocalDatabase,
  mode: IDBTransactionMode,
  run: (transaction: IDBTransaction) => IDBRequest<T>,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      Object.entries(stores).forEach(([store, keyPath]) => request.result.createObjectStore(store, { keyPath }));
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = db.transaction(Object.keys(stores), mode);
      const request = run(transaction);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}
