import { MAX_STORED_STANDARD_EDITS } from '@entropydrop/space-engine/constants/SpaceConstants.ts';
import type { SpaceStorage } from '@entropydrop/space-engine/storage/SpaceStorage.ts';
import {
  defaultSpaceStorageNamespace,
  OFFLINE_DATABASE_NAME,
  OFFLINE_STORAGE_KEY_PREFIX,
  ONLINE_DATABASE_NAME,
  spaceDatabaseName,
  type SpaceStorageNamespace,
} from '../../bootstrap/SpaceStorageNamespace.ts';
import { INVENTORY_STORAGE_KEYS } from '../inventory/InventoryStorageKeys.ts';
export type { SpaceStorage } from '@entropydrop/space-engine/storage/SpaceStorage.ts';
export {
  OFFLINE_DATABASE_NAME,
  OFFLINE_STORAGE_KEY_PREFIX,
  ONLINE_DATABASE_NAME,
  type SpaceStorageNamespace,
};

const DATABASE_VERSION = 1;
const OBJECT_STORE_NAME = 'persistent-values';

export interface EnumerableSpaceStorage extends SpaceStorage {
  readonly length?: number;
  key?(index: number): string | null;
}

export interface AsyncKeyValueBackend {
  entries(): Promise<Array<[string, SpaceStoredValue]>>;
  /** Read and update these keys within the same write transaction. */
  update?(keys: string[], resolve: (key: string, current: SpaceStoredValue | undefined) => SpaceStoredValue | null): Promise<void>;
  set(key: string, value: SpaceStoredValue): Promise<void>;
  remove(key: string): Promise<void>;
}

type SpaceStoredValue = string | Uint8Array;

export function isLargeSpaceStorageKey(key: string) {
  return INVENTORY_STORAGE_KEYS.some(candidate => candidate === key)
    || key.startsWith('space.world-edits.v3.')
    || key.startsWith('entropydrop_space_entities.');
}

export function isOfflineFallbackStorageKey(key: string) {
  if (!key.startsWith(OFFLINE_STORAGE_KEY_PREFIX)) return false;
  const innerKey = key.slice(OFFLINE_STORAGE_KEY_PREFIX.length);
  return isLargeSpaceStorageKey(innerKey) || innerKey.startsWith('space.offline.position.');
}

export function createPrefixedSpaceStorage(storage: SpaceStorage, prefix: string): SpaceStorage {
  return {
    getItem: key => storage.getItem(`${prefix}${key}`),
    setItem: (key, value) => storage.setItem(`${prefix}${key}`, value),
    removeItem: key => storage.removeItem(`${prefix}${key}`),
    ...(typeof storage.getBytes === 'function'
      ? { getBytes: (key: string) => storage.getBytes!(`${prefix}${key}`) }
      : {}),
    ...(typeof storage.setBytes === 'function'
      ? { setBytes: (key: string, value: Uint8Array) => storage.setBytes!(`${prefix}${key}`, value) }
      : {}),
  };
}

export function createMemorySpaceStorage(): SpaceStorage {
  const values = new Map<string, SpaceStoredValue>();
  return {
    degraded: 'memory',
    commit(changes) {
      for (const [key, value] of changes) {
        if (value === null) values.delete(key);
        else values.set(key, value);
      }
    },
    getItem: key => {
      const value = values.get(String(key));
      return typeof value === 'string' ? value : null;
    },
    setItem: (key, value) => {
      values.set(String(key), String(value));
    },
    getBytes: key => {
      const value = values.get(String(key));
      return value instanceof Uint8Array ? value.slice() : null;
    },
    setBytes: (key, value) => {
      values.set(String(key), value.slice());
    },
    removeItem: key => {
      values.delete(String(key));
    },
  };
}

function enumerableKeys(storage: EnumerableSpaceStorage | null) {
  if (!storage || typeof storage.length !== 'number' || typeof storage.key !== 'function') return [];
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (typeof key === 'string') keys.push(key);
  }
  return keys;
}

/**
 * Synchronous localStorage-compatible view backed by an asynchronously
 * committed IndexedDB object store. The browser entry point awaits hydration
 * before constructing the game, so existing engine code can keep synchronous
 * reads without blocking the main thread on disk I/O.
 */
export class BufferedIndexedDbStorage implements SpaceStorage {
  private readonly values: Map<string, SpaceStoredValue>;
  private readonly backend: AsyncKeyValueBackend;
  private readonly committed: Map<string, SpaceStoredValue>;
  onWriteError?: (error: unknown) => void;
  readonly recoveryKeys: string[] = [];
  private pendingWrites: Promise<void> = Promise.resolve();
  private writeErrors: unknown[] = [];

  private constructor(backend: AsyncKeyValueBackend, values: Map<string, SpaceStoredValue>) {
    this.backend = backend;
    this.values = values;
    this.committed = new Map(values);
  }

  static async hydrate(
    backend: AsyncKeyValueBackend,
    legacyStorage: EnumerableSpaceStorage | null = null,
    options: { namespace?: SpaceStorageNamespace } = {},
  ) {
    const namespace = options.namespace ?? 'online';
    const values = new Map(await backend.entries());

    // Migrate only high-volume game data belonging to this namespace.
    // Online mode migrates unprefixed legacy keys; offline mode migrates only
    // offline-prefixed fallback keys so online data and site auth tokens are
    // never read or modified.
    const keysToMigrate = enumerableKeys(legacyStorage).filter(
      namespace === 'offline' ? isOfflineFallbackStorageKey : isLargeSpaceStorageKey,
    );
    const recoveryKeys: string[] = [];
    for (const legacyKey of keysToMigrate) {
      const targetKey = namespace === 'offline'
        ? legacyKey.slice(OFFLINE_STORAGE_KEY_PREFIX.length)
        : legacyKey;
      const legacyValue = legacyStorage?.getItem(legacyKey);
      if (legacyValue != null) {
        // A fallback session has no reliable baseline. Never replace an
        // established offline save with a divergent copy after an outage.
        const existing = values.get(targetKey);
        const conflict = existing !== undefined && existing !== legacyValue;
        const keepPrimary = namespace === 'offline';
        const dest = conflict && keepPrimary ? 'space.recovery.' + targetKey : targetKey;
        const backup = 'space.recovery.' + targetKey;
        const changes = new Map<string, SpaceStoredValue>([[dest, legacyValue]]);
        if (conflict) {
          const recovery = keepPrimary ? legacyValue : existing;
          if (values.has(backup) && !sameValue(values.get(backup), recovery)) {
            recoveryKeys.push(legacyKey);
            continue; // A second conflict must not overwrite the previous recovery copy.
          }
          changes.set(backup, recovery);
          recoveryKeys.push(backup);
        }
        if (backend.update) {
          await backend.update([...changes.keys()], (key, current) => {
            if (!sameValue(current, values.get(key))) throw new Error('Storage changed during migration');
            return changes.get(key)!;
          });
        } else {
          if (conflict) await backend.set(backup, changes.get(backup)!);
          await backend.set(dest, legacyValue);
        }
        for (const [key, value] of changes) values.set(key, value);
      }
      try {
        legacyStorage?.removeItem(legacyKey);
      } catch {
        // A read-only legacy store is harmless; IndexedDB is already durable.
      }
    }

    const storage = new BufferedIndexedDbStorage(backend, values);
    storage.recoveryKeys.push(...recoveryKeys);
    return storage;
  }

  getItem(key: string) {
    const value = this.values.get(String(key));
    return typeof value === 'string' ? value : null;
  }

  setItem(key: string, value: string) {
    const normalizedKey = String(key);
    const normalizedValue = String(value);
    this.values.set(normalizedKey, normalizedValue);
    this.enqueueWrite(new Map([[normalizedKey, normalizedValue]]));
  }

  getBytes(key: string) {
    const value = this.values.get(String(key));
    return value instanceof Uint8Array ? value.slice() : null;
  }

  setBytes(key: string, value: Uint8Array) {
    const normalizedKey = String(key);
    const normalizedValue = value.slice();
    this.values.set(normalizedKey, normalizedValue);
    this.enqueueWrite(new Map([[normalizedKey, normalizedValue]]));
  }

  removeItem(key: string) {
    const normalizedKey = String(key);
    this.values.delete(normalizedKey);
    this.enqueueWrite(new Map([[normalizedKey, null]]));
  }

  async whenIdle() {
    await this.pendingWrites;
    if (this.writeErrors.length === 0) return;
    const errors = this.writeErrors.splice(0);
    throw errors.length === 1
      ? errors[0]
      : new AggregateError(errors, 'One or more IndexedDB writes failed');
  }

  commit(changes: ReadonlyMap<string, string | null>) {
    const snapshot = new Map(changes);
    return this.enqueueWrite(snapshot, true);
  }

  private enqueueWrite(changes: Map<string, SpaceStoredValue | null>, publishAfterCommit = false) {
    const run = this.pendingWrites.then(async () => {
      const resolve = (key: string, current: SpaceStoredValue | undefined) => {
        const value = changes.get(key)!;
        const baseline = this.committed.get(key);
        if (!isLargeSpaceStorageKey(key) || sameValue(current, baseline) || sameValue(current, value)) return value;
        if (changes.size === 1 && key.startsWith('space.world-edits.v3.')) {
          return mergeTerrain(baseline, current, value);
        }
        throw new Error(CONFLICT);
      };
      if (this.backend.update) {
        await this.backend.update([...changes.keys()], resolve);
      } else {
        // Simple adapters cannot promise multi-key atomicity.
        if (changes.size !== 1) throw new Error('Atomic storage is unavailable');
        const [key] = changes.keys();
        const value = resolve(key, new Map(await this.backend.entries()).get(key));
        if (value === null) await this.backend.remove(key);
        else await this.backend.set(key, value);
      }
      for (const [key, value] of changes) {
        // Keep this tab's acknowledged baseline, so a later local snapshot
        // cannot erase unrelated cells merged from another tab.
        for (const target of publishAfterCommit ? [this.committed, this.values] : [this.committed]) {
          if (value === null) target.delete(key);
          else target.set(key, value);
        }
      }
    });
    this.pendingWrites = run.catch(error => {
      if (this.writeErrors.length < 16) this.writeErrors.push(error);
      console.warn('Space could not persist browser data to IndexedDB.', error);
      this.onWriteError?.(error);
    });
    return run;
  }
}

const CONFLICT = 'Another tab changed this save. Keep this tab open and export your changes before reloading.';
function sameValue(a: SpaceStoredValue | undefined, b: SpaceStoredValue | undefined | null) {
  if (a === b || (a === undefined && b === null)) return true;
  return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((v, i) => v === b[i]);
}

// Only independent standard cells can be merged without resolving dependencies
// on microblocks, decorations, entities or the online outbox. Fail closed otherwise.
function mergeTerrain(base: SpaceStoredValue | undefined, current: SpaceStoredValue | undefined, next: SpaceStoredValue | null) {
  if (typeof current !== 'string' || typeof next !== 'string') throw new Error(CONFLICT);
  const incoming = JSON.parse(next);
  const cells = (value: SpaceStoredValue | undefined) => {
    const result = new Map<string, number[]>();
    if (value === undefined) return result;
    if (typeof value !== 'string') throw new Error(CONFLICT);
    const data = JSON.parse(value);
    if (data.version !== 3 || data.worldId !== incoming.worldId || !Array.isArray(data.standard)
        || data.micro?.length || data.decorations?.length || data.pendingBatches?.length) throw new Error(CONFLICT);
    for (const row of data.standard) result.set(row.slice(0, 3).join(','), row);
    return result;
  };
  const before = cells(base), disk = cells(current), local = cells(next);
  for (const key of new Set([...before.keys(), ...local.keys()])) {
    const original = JSON.stringify(before.get(key)), proposed = JSON.stringify(local.get(key));
    if (original === proposed) continue;
    const other = JSON.stringify(disk.get(key));
    if (other !== original && other !== proposed) throw new Error(CONFLICT);
    if (local.has(key)) disk.set(key, local.get(key)!);
    else disk.delete(key);
  }
  if (disk.size > MAX_STORED_STANDARD_EDITS) throw new Error('Combined world edits exceed the storage limit. Export your changes before closing this tab.');
  return JSON.stringify({ ...incoming, standard: [...disk.values()] });
}

class IndexedDbKeyValueBackend implements AsyncKeyValueBackend {
  private readonly database: IDBDatabase;

  private constructor(database: IDBDatabase) {
    this.database = database;
  }

  static open(factory: IDBFactory, databaseName: string = ONLINE_DATABASE_NAME) {
    return new Promise<IndexedDbKeyValueBackend>((resolve, reject) => {
      const request = factory.open(databaseName, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(OBJECT_STORE_NAME)) {
          database.createObjectStore(OBJECT_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(new IndexedDbKeyValueBackend(request.result));
      request.onerror = () => reject(request.error || new Error('Could not open IndexedDB'));
      request.onblocked = () => reject(new Error('IndexedDB upgrade was blocked by another tab'));
    });
  }

  entries() {
    return new Promise<Array<[string, SpaceStoredValue]>>((resolve, reject) => {
      const transaction = this.database.transaction(OBJECT_STORE_NAME, 'readonly');
      const request = transaction.objectStore(OBJECT_STORE_NAME).openCursor();
      const entries: Array<[string, SpaceStoredValue]> = [];
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (typeof cursor.key === 'string') {
          if (typeof cursor.value === 'string') {
            entries.push([cursor.key, cursor.value]);
          } else if (cursor.value instanceof Uint8Array) {
            entries.push([cursor.key, cursor.value.slice()]);
          } else if (cursor.value instanceof ArrayBuffer) {
            entries.push([cursor.key, new Uint8Array(cursor.value)]);
          } else if (ArrayBuffer.isView(cursor.value)) {
            const bytes = new Uint8Array(cursor.value.byteLength);
            bytes.set(new Uint8Array(cursor.value.buffer, cursor.value.byteOffset, cursor.value.byteLength));
            entries.push([cursor.key, bytes]);
          }
        }
        cursor.continue();
      };
      transaction.oncomplete = () => resolve(entries);
      transaction.onerror = () => reject(transaction.error || new Error('Could not read IndexedDB'));
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB read was aborted'));
    });
  }

  set(key: string, value: SpaceStoredValue) {
    return this.runWrite(store => store.put(value, key));
  }

  remove(key: string) {
    return this.runWrite(store => store.delete(key));
  }

  update(keys: string[], resolve: (key: string, current: SpaceStoredValue | undefined) => SpaceStoredValue | null) {
    return new Promise<void>((done, reject) => {
      const transaction = this.database.transaction(OBJECT_STORE_NAME, 'readwrite');
      const store = transaction.objectStore(OBJECT_STORE_NAME);
      let failure: unknown;
      transaction.oncomplete = () => done();
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Storage commit aborted'));
      for (const key of keys) {
        const request = store.get(key);
        request.onsuccess = () => {
          if (failure) return;
          try {
            const value = resolve(key, request.result);
            if (value === null) store.delete(key);
            else store.put(value, key);
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
      }
    });
  }

  private runWrite(operation: (store: IDBObjectStore) => IDBRequest) {
    return new Promise<void>((resolve, reject) => {
      const transaction = this.database.transaction(OBJECT_STORE_NAME, 'readwrite');
      operation(transaction.objectStore(OBJECT_STORE_NAME));
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB write was aborted'));
    });
  }
}

function resolveLocalStorage(): EnumerableSpaceStorage | null {
  try {
    return typeof globalThis.localStorage === 'undefined' ? null : globalThis.localStorage;
  } catch {
    return null;
  }
}

export interface CreateSpaceStorageOptions {
  indexedDb?: IDBFactory | null;
  legacyStorage?: EnumerableSpaceStorage | null;
  namespace?: SpaceStorageNamespace;
}

export async function createSpacePersistentStorage(options: CreateSpaceStorageOptions = {}): Promise<SpaceStorage | null> {
  const namespace = options.namespace ?? defaultSpaceStorageNamespace();
  const legacyStorage = options.legacyStorage === undefined
    ? resolveLocalStorage()
    : options.legacyStorage;
  const fallbackStorage = namespace === 'offline' && legacyStorage
    ? createPrefixedSpaceStorage(legacyStorage, OFFLINE_STORAGE_KEY_PREFIX)
    : legacyStorage;
  const factory = options.indexedDb === undefined ? globalThis.indexedDB : options.indexedDb;
  const fallback = (): SpaceStorage | null => fallbackStorage && {
    degraded: 'fallback',
    getItem: key => fallbackStorage.getItem(key),
    setItem: (key, value) => fallbackStorage.setItem(key, value),
    removeItem: key => fallbackStorage.removeItem(key),
  };
  if (!factory) return fallback();

  try {
    const backend = await IndexedDbKeyValueBackend.open(factory, spaceDatabaseName(namespace));
    return await BufferedIndexedDbStorage.hydrate(backend, legacyStorage, { namespace });
  } catch (error) {
    console.warn('Space is using localStorage because IndexedDB is unavailable.', error);
    return fallback();
  }
}
