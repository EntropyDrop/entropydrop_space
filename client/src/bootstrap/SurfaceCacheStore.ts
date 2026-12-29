import { surfaceCacheDatabaseName, type SpaceStorageNamespace } from './SpaceStorageNamespace.ts';
import type { SurfaceCacheRecord } from './SurfaceSnapshotCodec.ts';

export const STORE = 'snapshots';
export const META = 'metadata';
export const ACCOUNTING = 'accounting';
export const MANIFESTS = 'manifests';
export const TOTAL = 'bytes';

interface CacheMetadata { digest: string; size: number; accessed: number }

/** Both threads use the same schema and atomic LRU accounting. The page
 * selects the namespace because a worker has no offline route to inspect. */
export function createSurfaceCacheStore(namespace: SpaceStorageNamespace) {
  let database: Promise<IDBDatabase | null> | undefined;
  const open = () => database ??= new Promise(resolve => {
    if (typeof indexedDB === 'undefined') { resolve(null); return; }
    try {
      const request = indexedDB.open(surfaceCacheDatabaseName(namespace), 3);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'digest' });
        if (!db.objectStoreNames.contains(META)) {
          const store = db.createObjectStore(META, { keyPath: 'digest' });
          store.createIndex('accessed', 'accessed');
        }
        if (!db.objectStoreNames.contains(ACCOUNTING)) db.createObjectStore(ACCOUNTING);
        if (!db.objectStoreNames.contains(MANIFESTS)) {
          db.createObjectStore(MANIFESTS, { keyPath: 'key' }).createIndex('accessed', 'accessed');
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
      request.onerror = request.onblocked = () => resolve(null);
    } catch { resolve(null); }
  });
  async function transact<T>(stores: string[], mode: IDBTransactionMode,
    action: (transaction: IDBTransaction, result: (value: T) => void) => void): Promise<T | undefined> {
    const db = await open();
    if (!db) return undefined;
    return new Promise(resolve => {
      try {
        const transaction = db.transaction(stores, mode);
        let value: T | undefined;
        transaction.oncomplete = () => resolve(value);
        transaction.onerror = transaction.onabort = () => resolve(undefined);
        action(transaction, result => { value = result; });
      } catch { resolve(undefined); }
    });
  }
  // v1 rows have no total. Scan their small metadata once, atomically with the
  // first mutation. Later transactions (including other tabs) update the total.
  function withTotal(transaction: IDBTransaction, apply: (total: number) => void) {
    const accounting = transaction.objectStore(ACCOUNTING);
    const request = accounting.get(TOTAL);
    request.onsuccess = () => {
      if (Number.isSafeInteger(request.result) && request.result >= 0) {
        apply(request.result);
        return;
      }
      let total = 0;
      const cursor = transaction.objectStore(META).openCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (entry) { total += Number(entry.value.size) || 0; entry.continue(); }
        else { accounting.put(total, TOTAL); apply(total); }
      };
    };
  }

  function read(digest: string) {
    return transact<SurfaceCacheRecord>([STORE], 'readonly', (transaction, result) => {
      const request = transaction.objectStore(STORE).get(digest);
      request.onsuccess = () => result(request.result);
    });
  }

  function write(row: SurfaceCacheRecord, budget: number) {
    const { digest } = row;
    const storedSize = row.bytes.byteLength;
    if (storedSize > budget) return true;
    return transact<boolean>([STORE, META, ACCOUNTING], 'readwrite', (transaction, result) => {
      const store = transaction.objectStore(STORE), meta = transaction.objectStore(META);
      const accounting = transaction.objectStore(ACCOUNTING);
      withTotal(transaction, currentTotal => {
        const previous = meta.get(digest);
        previous.onsuccess = () => {
          let total = currentTotal - (Number(previous.result?.size) || 0) + storedSize;
          const commit = () => {
            store.put(row);
            meta.put({ digest, size: storedSize, accessed: Date.now() });
            accounting.put(total, TOTAL);
            result(true);
          };
          if (total <= budget) { commit(); return; }
          // Visit only the oldest victims needed to make room, not every key.
          const cursor = meta.index('accessed').openCursor();
          cursor.onsuccess = () => {
            const entry = cursor.result;
            if (!entry) { commit(); return; }
            const victim = entry.value as CacheMetadata;
            if (victim.digest !== digest) {
              store.delete(victim.digest); entry.delete(); total -= victim.size;
            }
            if (total <= budget) commit();
            else entry.continue();
          };
        };
      });
    });
  }
  return { open, transact, withTotal, read, write };
}
