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

  async update(keys: string[], resolve: (key: string, current: string | Uint8Array | undefined) => string | Uint8Array | null) {
    const before = new Map(this.values);
    try {
      for (const key of keys) {
        const value = resolve(key, this.values.get(key));
        if (value === null) await this.remove(key);
        else await this.set(key, value);
      }
    } catch (error) {
      this.values.clear();
      for (const [key, value] of before) this.values.set(key, value);
      throw error;
    }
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
  assert.equal(storage?.degraded, 'fallback');
  storage?.setItem('test', 'value');
  assert.equal(legacy.getItem('test'), 'value');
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

test('review: a read-only visit during an IndexedDB outage must not erase a backpack', async () => {
  const { IDBFactory } = await import('fake-indexeddb');
  const { addInventoryItem } = await import('../src/engine/inventory/Backpack.ts');
  const { loadBackpack, saveBackpack } = await import('../src/engine/inventory/BackpackPersistence.ts');
  const options = {
    namespace: 'offline' as const, indexedDb: new IDBFactory(), legacyStorage: new EnumerableMemoryStorage(),
  };
  const first = await createSpacePersistentStorage(options);
  assert.ok(first);
  const { inventories } = loadBackpack(first);
  addInventoryItem(inventories, 'blockset', {
    kind: 'blockset', name: 'Keepsake', blocks: [{ dx: 0, dy: 0, dz: 0, size: 1, color: 123 }],
  });
  assert.equal(saveBackpack(inventories, 'item', first), true);
  await first.whenIdle?.();
  const count = async () => loadBackpack(await createSpacePersistentStorage(options))
    .inventories.item.items.filter(Boolean).length;
  assert.equal(await count(), 1);
  loadBackpack(await createSpacePersistentStorage({ ...options, indexedDb: null }));
  assert.equal(await count(), 1);
});

test('review: two successful saves in separate tabs retain disjoint edits', async () => {
  const { WorldEditPersistence } = await import('@entropydrop/space-engine/voxel/WorldEditPersistence.ts');
  const backend = new MemoryBackend();
  async function tab() {
    const storage = await BufferedIndexedDbStorage.hydrate(backend);
    const edits = new WorldEditPersistence({ worldId: 'offline-test', storage });
    return { edits, storage };
  }
  const [a, b] = await Promise.all([tab(), tab()]);
  for (const [index, current] of [a, b].entries()) {
    current.edits.recordStandard(index + 1, 160, 1, 1, 0xff00ff);
    assert.equal(current.edits.flush(), true);
    await current.storage.whenIdle();
  }
  const { edits } = await tab();
  assert.deepEqual([...edits.getStandardEditsForChunk(0, 0)].map(e => e.x).sort(), [1, 2]);
});

for (const failure of ['terrain', 'entities'] as const) {
  test('review: interrupted disassembly preserves exactly one copy after failure of ' + failure, async () => {
    const { Scene } = await import('three');
    const { World } = await import('@entropydrop/space-engine/voxel/World.ts');
    const { worldEditStorageKey } = await import('@entropydrop/space-engine/voxel/WorldEditPersistence.ts');
    const { ContraptionManager, worldEntitiesStorageKey } =
      await import('@entropydrop/space-engine/contraption/ContraptionManager.ts');
    const worldId = 'offline-test';
    const backend = new MemoryBackend();
    const storage = await BufferedIndexedDbStorage.hydrate(backend);
    const scene = new Scene();
    const world = new World(scene, 1337, { worldId, storage });
    const manager = new ContraptionManager(scene, world, null, null, storage);
    manager.setWorldId(worldId);
    for (const x of [3, 4]) world.setBlock(x, 180, 3, 1, false, 0x48dbfb);
    manager.setCornerA({ x: 3, y: 180, z: 3 });
    manager.setCornerB({ x: 4, y: 180, z: 3 });
    const entity = manager.assembleSelection();
    assert.ok(entity);
    assert.equal(await manager.pendingWorldCommit, true);
    manager.saveEntitiesToStorage();
    world.flushPersistedEdits();
    await storage.whenIdle();
    const count = () => JSON.parse(String(backend.values.get(worldEntitiesStorageKey(worldId)))).entities.length;
    assert.equal(count(), 1);
    const failedKey = failure === 'terrain' ? worldEditStorageKey(worldId) : worldEntitiesStorageKey(worldId);
    const write = backend.set.bind(backend);
    backend.set = async (key, value) => {
      if (key === failedKey) throw new Error('Simulated write failure');
      await write(key, value);
    };
    const failed = manager.disassembleContraption(entity);
    assert.equal(world.setBlock(3, 180, 3, 1, false, 777), false, 'a rollback cannot erase a concurrent edit');
    assert.equal(world.subdivideBlock(3, 180, 3), 0);
    assert.equal(await failed, false);
    assert.match(manager.lastDisassemblyError, /Simulated write failure/);
    assert.ok(manager.contraptions.includes(entity));
    assert.equal(world.getBlock(3, 180, 3), 0);
    await assert.rejects(storage.whenIdle(), /Simulated write failure/);
    const restored = new World(new Scene(), 1337, { worldId, storage: await BufferedIndexedDbStorage.hydrate(backend) });
    restored.getOrCreateChunk(0, 0);
    const blocks = [3, 4].filter(x => restored.getBlock(x, 180, 3) !== 0).length;
    assert.deepEqual({ blocks, entities: count() }, { blocks: 0, entities: 1 });
    backend.set = write;
    assert.equal(await manager.disassembleContraption(entity), true);
    assert.equal(count(), 0);
    assert.equal(manager.contraptions.length, 0);
  });
}

test('an IndexedDB transaction aborts both keys if another page changed one', async () => {
  const { IDBFactory } = await import('fake-indexeddb');
  const options = { namespace: 'offline' as const, indexedDb: new IDBFactory(), legacyStorage: null };
  const a = await createSpacePersistentStorage(options);
  const b = await createSpacePersistentStorage(options);
  assert.ok(a?.commit && b?.commit);
  const terrain = 'space.world-edits.v3.example', entities = 'entropydrop_space_entities.example';
  await a.commit(new Map([[entities, 'original']]));
  await assert.rejects(Promise.resolve(b.commit(new Map([[terrain, 'stale'], [entities, 'stale']]))), /Another tab/);
  const reloaded = await createSpacePersistentStorage(options);
  assert.equal(reloaded?.getItem(terrain), null);
  assert.equal(reloaded?.getItem(entities), 'original');
  await a.commit(new Map([[terrain, 'new'], [entities, 'updated']]));
  const latest = await createSpacePersistentStorage(options);
  assert.equal(latest?.getItem(terrain), 'new');
  assert.equal(latest?.getItem(entities), 'updated');
});

test('fallback edits are recoverable without replacing a pre-existing offline backpack', async () => {
  const { IDBFactory } = await import('fake-indexeddb');
  const options = { namespace: 'offline' as const, indexedDb: new IDBFactory(), legacyStorage: new EnumerableMemoryStorage() };
  const key = 'space.backpack.v10.pb';
  const a = await createSpacePersistentStorage(options);
  a!.setBytes!(key, Uint8Array.of(11));
  await a!.whenIdle!();
  const fallback = await createSpacePersistentStorage({ ...options, indexedDb: null });
  fallback!.setItem(key, 'fallback');
  const restored = await createSpacePersistentStorage(options);
  assert.deepEqual(restored!.getBytes!(key), Uint8Array.of(11));
  assert.equal(restored!.getItem(restored!.recoveryKeys![0]), 'fallback');
});

test('a failed local flush stays retryable with no new edits', async () => {
  const { WorldEditPersistence } = await import('@entropydrop/space-engine/voxel/WorldEditPersistence.ts');
  const backend = new MemoryBackend();
  const storage = await BufferedIndexedDbStorage.hydrate(backend);
  const edits = new WorldEditPersistence({ worldId: 'test', storage });
  edits.recordStandard(1, 180, 3, 1, 10);
  backend.failNextWrite = true;
  assert.equal(edits.flush(), true);
  await assert.rejects(storage.whenIdle(), /simulated/);
  assert.equal(edits.flush(), true);
  await storage.whenIdle();
  assert.equal(backend.values.size, 1);
});
