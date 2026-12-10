import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BufferedIndexedDbStorage,
  createSpacePersistentStorage,
  isLargeSpaceStorageKey,
  isOfflineFallbackStorageKey,
  OFFLINE_DATABASE_NAME,
  OFFLINE_STORAGE_KEY_PREFIX,
  ONLINE_DATABASE_NAME,
  type AsyncKeyValueBackend,
} from '../src/engine/storage/BrowserStorage.ts';

class MemoryBackend implements AsyncKeyValueBackend {
  readonly values = new Map<string, string | Uint8Array>();
  failNextWrite = false;

  constructor(entries: Array<[string, string | Uint8Array]> = []) {
    for (const [key, value] of entries) this.values.set(key, value);
  }

  async entries() {
    return [...this.values.entries()];
  }

  async set(key: string, value: string | Uint8Array) {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error('simulated IndexedDB failure');
    }
    this.values.set(key, value);
  }

  async remove(key: string) {
    this.values.delete(key);
  }
}

class EnumerableMemoryStorage {
  readonly values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, String(value));
  }

  removeItem(key: string) {
    this.values.delete(key);
  }
}

test('large game payloads are selected for IndexedDB while synchronous preferences stay local', () => {
  for (const version of [8, 9, 10]) assert.equal(isLargeSpaceStorageKey(`space.backpack.v${version}.pb`), true);
  assert.equal(isLargeSpaceStorageKey('space.backpack.v5.pb'), false);
  assert.equal(isLargeSpaceStorageKey('space.backpack.v3.pb'), false);
  assert.equal(isLargeSpaceStorageKey('space.backpack.v2'), false);
  assert.equal(isLargeSpaceStorageKey('space.world-edits.v3.world-a'), true);
  assert.equal(isLargeSpaceStorageKey('space.world-edits.v1.world-a'), false);
  assert.equal(isLargeSpaceStorageKey('entropydrop_space_entities.world-a'), true);
  assert.equal(isLargeSpaceStorageKey('token'), false);
  assert.equal(isLargeSpaceStorageKey('space_setting_fov'), false);
  assert.equal(isLargeSpaceStorageKey('space_palette_colors'), false);
});

test('IndexedDB hydration migrates legacy large payloads and preserves fallback-session writes', async () => {
  const legacy = new EnumerableMemoryStorage();
  legacy.setItem('token', 'keep-synchronous');
  legacy.setItem('space_setting_fov', '80');
  legacy.setItem('space.world-edits.v3.world-a', 'legacy-terrain');
  legacy.setItem('entropydrop_space_entities.world-a', 'legacy-entities');
  legacy.setItem('space.backpack.v10.pb', 'fallback-session-backpack');
  const backend = new MemoryBackend([['space.backpack.v10.pb', 'older-indexeddb-backpack']]);

  const storage = await BufferedIndexedDbStorage.hydrate(backend, legacy);

  assert.equal(storage.getItem('space.world-edits.v3.world-a'), 'legacy-terrain');
  assert.equal(storage.getItem('entropydrop_space_entities.world-a'), 'legacy-entities');
  assert.equal(storage.getItem('space.backpack.v10.pb'), 'fallback-session-backpack');
  assert.equal(backend.values.get('space.backpack.v10.pb'), 'fallback-session-backpack');
  assert.equal(backend.values.get('space.world-edits.v3.world-a'), 'legacy-terrain');
  assert.equal(legacy.getItem('space.world-edits.v3.world-a'), null);
  assert.equal(legacy.getItem('entropydrop_space_entities.world-a'), null);
  assert.equal(legacy.getItem('space.backpack.v10.pb'), null);
  assert.equal(legacy.getItem('token'), 'keep-synchronous');
  assert.equal(legacy.getItem('space_setting_fov'), '80');
});

test('the hydrated adapter is synchronous in memory and exposes durable write completion', async () => {
  const backend = new MemoryBackend();
  const storage = await BufferedIndexedDbStorage.hydrate(backend);

  storage.setItem('space.backpack.v8.pb', 'payload');
  assert.equal(storage.getItem('space.backpack.v8.pb'), 'payload');
  await storage.whenIdle();
  assert.equal(backend.values.get('space.backpack.v8.pb'), 'payload');

  const bytes = Uint8Array.from([8, 5, 26, 0]);
  storage.setBytes('space.backpack.v8.pb', bytes);
  bytes[0] = 0;
  assert.deepEqual(storage.getBytes('space.backpack.v8.pb'), Uint8Array.from([8, 5, 26, 0]));
  assert.equal(storage.getItem('space.backpack.v8.pb'), null);
  await storage.whenIdle();
  assert.deepEqual(backend.values.get('space.backpack.v8.pb'), Uint8Array.from([8, 5, 26, 0]));

  storage.removeItem('space.backpack.v8.pb');
  assert.equal(storage.getBytes('space.backpack.v8.pb'), null);
  await storage.whenIdle();
  assert.equal(backend.values.has('space.backpack.v8.pb'), false);

  backend.failNextWrite = true;
  const originalWarn = console.warn;
  console.warn = () => undefined;
  try {
    storage.setItem('space.backpack.v8.pb', 'retryable');
    await assert.rejects(storage.whenIdle(), /simulated IndexedDB failure/);
  } finally {
    console.warn = originalWarn;
  }
});

test('storage creation falls back to localStorage when IndexedDB is unavailable', async () => {
  const legacy = new EnumerableMemoryStorage();
  const storage = await createSpacePersistentStorage({ indexedDb: null, legacyStorage: legacy });
  assert.equal(storage, legacy);
});

test('offline storage opens a dedicated IndexedDB database and never migrates online or site keys', async () => {
  const opened: string[] = [];
  const fakeFactory = {
    open(name: string) {
      opened.push(name);
      const req: any = {
        result: null,
        error: new Error('unavailable'),
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => req.onerror?.());
      return req;
    },
  } as unknown as IDBFactory;

  const legacy = new EnumerableMemoryStorage();
  legacy.setItem('token', 'main-site-token');
  legacy.setItem('space.backpack.v10.pb', 'online-backpack');
  legacy.setItem('space.world-edits.v3.online-world', 'online-terrain');
  legacy.setItem('entropydrop_space_entities.online-world', 'online-entities');

  const originalWarn = console.warn;
  console.warn = () => undefined;
  let fallback: Awaited<ReturnType<typeof createSpacePersistentStorage>>;
  try {
    fallback = await createSpacePersistentStorage({
      indexedDb: fakeFactory,
      legacyStorage: legacy,
      namespace: 'offline',
    });
  } finally {
    console.warn = originalWarn;
  }

  assert.deepEqual(opened, [OFFLINE_DATABASE_NAME]);
  assert.notEqual(OFFLINE_DATABASE_NAME, ONLINE_DATABASE_NAME);
  assert.ok(fallback);

  // Offline fallback reads/writes stay strictly behind the offline prefix.
  assert.equal(fallback.getItem('space.backpack.v10.pb'), null);
  fallback.setItem('space.backpack.v10.pb', 'offline-backpack');
  fallback.setItem('space.world-edits.v3.offline-nature-v1', 'offline-terrain');
  fallback.setItem('entropydrop_space_entities.offline-nature-v1', 'offline-entities');
  fallback.setItem('space.offline.position.offline-nature-v1', '{"x_cm":1}');

  assert.equal(legacy.getItem('token'), 'main-site-token');
  assert.equal(legacy.getItem('space.backpack.v10.pb'), 'online-backpack');
  assert.equal(legacy.getItem('space.world-edits.v3.online-world'), 'online-terrain');
  assert.equal(legacy.getItem('entropydrop_space_entities.online-world'), 'online-entities');
  assert.equal(legacy.getItem(`${OFFLINE_STORAGE_KEY_PREFIX}space.backpack.v10.pb`), 'offline-backpack');
  assert.equal(isOfflineFallbackStorageKey(`${OFFLINE_STORAGE_KEY_PREFIX}space.backpack.v10.pb`), true);
  assert.equal(isOfflineFallbackStorageKey('space.backpack.v10.pb'), false);
  assert.equal(isOfflineFallbackStorageKey(`${OFFLINE_STORAGE_KEY_PREFIX}token`), false);

  // When IndexedDB recovers, offline hydration migrates only offline-prefixed keys.
  const offlineBackend = new MemoryBackend();
  const hydrated = await BufferedIndexedDbStorage.hydrate(offlineBackend, legacy, { namespace: 'offline' });
  assert.equal(hydrated.getItem('space.backpack.v10.pb'), 'offline-backpack');
  assert.equal(hydrated.getItem('space.world-edits.v3.offline-nature-v1'), 'offline-terrain');
  assert.equal(hydrated.getItem('entropydrop_space_entities.offline-nature-v1'), 'offline-entities');
  assert.equal(hydrated.getItem('space.offline.position.offline-nature-v1'), '{"x_cm":1}');
  assert.equal(hydrated.getItem('space.world-edits.v3.online-world'), null);
  assert.equal(hydrated.getItem('token'), null);

  // Online keys and main-site token remain completely untouched in localStorage.
  assert.equal(legacy.getItem('token'), 'main-site-token');
  assert.equal(legacy.getItem('space.backpack.v10.pb'), 'online-backpack');
  assert.equal(legacy.getItem('space.world-edits.v3.online-world'), 'online-terrain');
  assert.equal(legacy.getItem('entropydrop_space_entities.online-world'), 'online-entities');
  assert.equal(legacy.getItem(`${OFFLINE_STORAGE_KEY_PREFIX}space.backpack.v10.pb`), null);
});
