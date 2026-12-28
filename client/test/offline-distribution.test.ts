import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineSession, enterOfflineSpace } from '../src/bootstrap/OfflineSpace.ts';
import {
  astraEntryZones,
  createLocalDistantTerrainRemote,
  type LocalDistantWorkerLike,
} from '../src/bootstrap/LocalDistantTerrain.ts';
import type { SurfaceByteCache } from '../src/bootstrap/SurfaceDiskCache.ts';
import { isLocalOfflineRoute } from '../src/bootstrap/SpaceFeatures.ts';
import {
  isSiteHostedOfflineLocation,
  OFFLINE_WORLD_CHOICES,
  offlineWorldChoices,
  offlineWorldHref,
  onlineSpaceUrl,
  replaceUnavailableWorldLink,
  resolveOfflineWorldSlug,
} from '../src/bootstrap/SpaceSiteLinks.ts';
import { OFFLINE_STORAGE_KEY_PREFIX } from '../src/bootstrap/SpaceStorageNamespace.ts';
import { WorldEditPersistence } from '@entropydrop/space-engine/voxel/WorldEditPersistence.ts';

function storageFixture() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

test('offline distribution includes three deterministic worlds without credentials or remote services', () => {
  for (const [world, version] of [['aether-archipelago', 3], ['nature', 1], ['copper-metropolis', 2]] as const) {
    const session = createOfflineSession(null, world);
    assert.equal(session.world.slug, world);
    assert.equal(session.world.terrain_generator_version, version);
    assert.match(session.world.id, /^offline-/);
    assert.equal(session.token, '');
    assert.equal(session.api_origin, '');
    assert.equal(session.websocket_url, '');
    assert.equal(session.terrain_edit_remote, null);
    assert.equal(session.world.surface_snapshot_url, '');
    assert.equal(typeof session.surface_snapshot_remote?.loadAll, 'function');
    assert.equal(session.latency_monitor, null);
    assert.equal(session.player.is_admin, false);
    assert.equal(session.skin_object_url, session.player.skin_url);
  }
  for (const world of [undefined, 'default', 'unknown', 'atomic', '__proto__']) {
    assert.equal(createOfflineSession(null, world).world.slug, 'aether-archipelago');
  }
});

test('development offline route enables atomic without exposing it in production', async () => {
  assert.equal(isLocalOfflineRoute({ hostname: 'localhost', pathname: '/space/offline/' }), true);
  assert.equal(isLocalOfflineRoute({ hostname: '127.0.0.1', pathname: '/space/offline' }), true);
  assert.equal(isLocalOfflineRoute({ hostname: 'localhost', pathname: '/space/app/' }), false);
  assert.equal(isLocalOfflineRoute({ hostname: 'entropydrop.com', pathname: '/space/offline/' }), false);

  assert.equal(resolveOfflineWorldSlug('atomic'), 'aether-archipelago');
  assert.equal(resolveOfflineWorldSlug('atomic', { includeDevWorlds: true }), 'atomic');
  assert.deepEqual(
    offlineWorldChoices(true).map(item => item.slug),
    ['aether-archipelago', 'nature', 'copper-metropolis', 'atomic', 'aether-citadels', 'atomic-transit'],
  );
  assert.equal(
    offlineWorldHref('atomic', 'http://localhost:5173/space/offline/?world=nature', { includeDevWorlds: true }),
    'http://localhost:5173/space/offline/?world=atomic',
  );
  assert.equal(
    offlineWorldHref('atomic', 'https://entropydrop.com/space/offline/?world=nature'),
    'https://entropydrop.com/space/offline/?world=aether-archipelago',
  );

  const storage = storageFixture();
  const session = createOfflineSession(storage, 'atomic', { includeDevWorlds: true });
  assert.equal(session.world.id, 'offline-atomic-v16');
  assert.equal(session.world.slug, 'atomic');
  assert.equal(session.world.seed, 42);
  assert.equal(session.world.terrain_generator_version, 16);
  assert.equal(session.player.start_x_cm, 819250);
  assert.equal(session.player.start_y_cm, 4200);
  assert.equal(session.player.start_z_cm, 102450);
  assert.equal(session.player.start_yaw_q15, 16384);
  assert.equal(session.token, '');
  await session.player_position_remote.save({ x_cm: 810000, y_cm: 4500, z_cm: 101000, yaw_q15: 0 });
  assert.equal(createOfflineSession(storage, 'atomic', { includeDevWorlds: true }).player.start_x_cm, 810000);
});

test('new layouts cannot overwrite old positions, voxel edits or distant manifests', async () => {
  const dev = { includeDevWorlds: true };
  const storage = storageFixture();
  const manifests: string[] = [];
  const cache: SurfaceByteCache = {
    async get() { return undefined; }, async put() {}, async remove() {},
    async getManifest(key) { manifests.push(key); return undefined; },
  };
  for (const [slug, version, nextSlug, nextVersion] of [
    ['aether-archipelago', 3, 'aether-citadels', 18],
    ['atomic', 16, 'atomic-transit', 19],
  ] as const) {
    const worldId = `offline-${slug}-v${version}`;
    const positionKey = `space.offline.position.${worldId}`, editsKey = `space.world-edits.v3.${worldId}`;
    const position = JSON.stringify({ x_cm: 820700, y_cm: 7800, z_cm: 102400, yaw_q15: -123 });
    const edits = JSON.stringify({ version: 3, worldId, standard: [[8207, 77, 1024, 1, 0xabc123]],
      micro: [[65656, 624, 8192, 0x456789]], pendingBatches: [] });
    storage.setItem(positionKey, position);
    storage.setItem(editsKey, edits);

    const next = createOfflineSession(storage, nextSlug, dev);
    assert.equal(next.world.id, `offline-${nextSlug}-v${nextVersion}`);
    assert.equal(next.world.terrain_generator_version, nextVersion);
    assert.equal(next.player.start_x_cm, 819250);
    assert.equal(resolveOfflineWorldSlug(nextSlug), 'aether-archipelago');
    const fresh = new WorldEditPersistence({ worldId: next.world.id, storage });
    assert.equal([...fresh.getStandardEditsForChunk(512, 64)].length, 0);
    assert.equal([...fresh.getMicroEditsForChunk(512, 64)].length, 0);
    fresh.recordStandard(8207, 77, 1024, 1, 0x123456);
    assert.ok(fresh.flush());
    await next.player_position_remote.save({ x_cm: 12345, y_cm: 9000, z_cm: 65432, yaw_q15: 45 });
    assert.equal(createOfflineSession(storage, nextSlug, dev).player.start_x_cm, 12345);

    const old = createOfflineSession(storage, slug, dev);
    assert.equal(old.world.id, worldId);
    assert.equal(old.world.terrain_generator_version, version);
    assert.equal(old.player.start_x_cm, 820700);
    assert.equal(old.player.start_yaw_q15, -123);
    const restored = new WorldEditPersistence({ worldId: old.world.id, storage });
    assert.equal([...restored.getStandardEditsForChunk(512, 64)][0].color, 0xabc123);
    assert.equal([...restored.getMicroEditsForChunk(512, 64)][0].color, 0x456789);
    assert.equal(storage.getItem(positionKey), position);
    assert.equal(storage.getItem(editsKey), edits);

    for (const { world } of [old, next]) {
      const remote = createLocalDistantTerrainRemote(world.seed, world.terrain_generator_version, {
        byteCache: cache,
        createWorker: () => ({ onmessage: null, onerror: null, postMessage() {}, terminate() {} }),
      });
      await remote.loadAll(() => {}, undefined, {
        overviewOnly: true, getZoneDemand: () => ({ sampleSize: 64, priority: 0 }),
      });
      await remote.clearCache?.();
    }
    assert.deepEqual(manifests.slice(-2), [version, nextVersion].map(v => JSON.stringify(['local-distant-v7', 42, v])));
  }
});

test('retired map links resolve to an available offline world without touching the old save', async () => {
  assert.deepEqual(OFFLINE_WORLD_CHOICES.map(item => item.slug), ['aether-archipelago', 'nature', 'copper-metropolis']);
  const storage = storageFixture();
  const key = 'space.offline.position.offline-astra-63-v17';
  const previous = JSON.stringify({ x_cm: 285, y_cm: 6000, z_cm: 1828, yaw_q15: 711, pitch_q15: 3598 });
  storage.setItem(key, previous);
  for (const slug of ['astra-63', 'astra63', 'ASTRA-63']) {
    assert.equal(resolveOfflineWorldSlug(slug), 'aether-archipelago');
    const session = createOfflineSession(storage, slug);
    assert.equal(session.world.id, 'offline-aether-archipelago-v3');
    assert.notEqual(session.player.start_x_cm, 285);
    await session.player_position_remote.save({ x_cm: 810000, y_cm: 18000, z_cm: 100000, yaw_q15: 0 });
    assert.equal(storage.getItem(key), previous);
  }
  assert.equal(offlineWorldHref('nature', 'http://localhost/?world=astra-63&site=cedar&ring=1'),
    'http://localhost/?world=nature');
});

test('unavailable local map bookmarks drop obsolete destinations and keep unrelated controls', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const href = 'http://localhost/space/app/?dev_offline=1&world=astra-63&site=meridian&ring=1#local';
  const changes: string[] = [];
  const history = { state: { tab: 2 }, replaceState(state: unknown, _: string, url: URL) {
    assert.equal(state, history.state);
    changes.push(url.href);
  }};
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { href }, history } });
  replaceUnavailableWorldLink('default', 'nature');
  replaceUnavailableWorldLink('atomic', 'atomic');
  replaceUnavailableWorldLink('astra-63', 'copper-metropolis');
  assert.deepEqual(changes, ['http://localhost/space/app/?dev_offline=1&world=copper-metropolis#local']);
});

test('surface warmup handles all four corners of the same terrain', () => {
  assert.deepEqual(astraEntryZones(2.5, 27.5), [[0, 0], [31, 0], [0, 3], [31, 3]]);
  assert.deepEqual(astraEntryZones(16380, 2040), [[31, 3], [0, 3], [31, 0], [0, 0]]);
});

test('offline player saves survive restart and stay isolated per world', async () => {
  const storage = storageFixture();
  const session = createOfflineSession(storage);
  const position = { x_cm: 12345, y_cm: 6789, z_cm: 23456, yaw_q15: -900 };
  await session.player_position_remote.save(position);
  const restored = createOfflineSession(storage);
  assert.equal(restored.player.start_x_cm, position.x_cm);
  assert.equal(restored.player.start_y_cm, position.y_cm);
  assert.equal(restored.player.start_z_cm, position.z_cm);
  assert.equal(restored.player.start_yaw_q15, position.yaw_q15);
  assert.notEqual(createOfflineSession(storage, 'nature').player.start_x_cm, position.x_cm);
  await session.player_position_remote.save({ ...position, x_cm: NaN });
  assert.equal(createOfflineSession(storage).player.start_x_cm, position.x_cm);
  storage.setItem(`space.offline.position.${session.world.id}`, '{broken');
  assert.equal(createOfflineSession(storage).player.start_x_cm, createOfflineSession(null).player.start_x_cm);
});

test('offline terrain edits remain available to a new persistence instance', () => {
  const storage = storageFixture();
  const session = createOfflineSession(storage, 'nature');
  const edits = new WorldEditPersistence({ worldId: session.world.id, storage });
  edits.recordStandard(10, 20, 30, 1, 0xff0000);
  assert.equal(edits.flush(), true);
  const restored = new WorldEditPersistence({ worldId: session.world.id, storage });
  const saved = [...restored.getStandardEditsForChunk(0, 1)];
  assert.equal(saved.length, 1);
  assert.deepEqual(saved, [...edits.getStandardEditsForChunk(0, 1)]);
});

test('offline entry starts without contacting an account API and reports startup failures', async t => {
  const original = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const elements = new Map<string, any>();
  for (const id of ['gate', 'status', 'progress', 'progress-fill', 'progress-value', 'action']) {
    elements.set(`space-entry-${id}`, { hidden: false, style: {}, textContent: '', setAttribute() {}, classList: { add() {} } });
  }
  setGlobal('document', { getElementById: (id: string) => elements.get(id) ?? null });
  setGlobal('window', { location: { search: '?world=nature' } });
  setGlobal('localStorage', storageFixture());
  setGlobal('indexedDB', undefined);
  setGlobal('fetch', () => assert.fail('offline entry must not fetch account or world APIs'));
  let started = 0;
  await enterOfflineSpace(async (session, storage, report) => {
    assert.equal(session.world.slug, 'nature');
    assert.ok(storage);
    report(95, 'Loading terrain');
    started++;
  });
  assert.equal(started, 1);
  assert.equal(elements.get('space-entry-gate').hidden, true);
  assert.equal(elements.get('space-entry-progress-value').textContent, '100%');
  setGlobal('console', { ...console, error() {} });
  await enterOfflineSpace(async () => { throw new Error('WebGPU unavailable'); });
  assert.equal(elements.get('space-entry-gate').hidden, false);
  assert.match(elements.get('space-entry-status').textContent, /WebGPU unavailable/);
  assert.equal(elements.get('space-entry-action').href, 'https://space.entropydrop.com/');
});

test('offline feature links point to the online Space and select the intended panel', () => {
  for (const panel of ['market', 'agent-build'] as const) {
    const url = new URL(onlineSpaceUrl(panel));
    assert.equal(url.origin, 'https://space.entropydrop.com');
    assert.equal(url.searchParams.get('panel'), panel);
  }
});

test('enterOfflineSpace isolates fallback writes from online keys and main-site auth tokens', async t => {
  const original = new Map<string, PropertyDescriptor | undefined>();
  const setGlobal = (key: string, value: unknown) => {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  t.after(() => {
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const backing = new Map<string, string>([
    ['token', 'site-auth-token'],
    ['space.backpack.v10.pb', 'online-backpack'],
  ]);
  const sharedLocalStorage = {
    get length() { return backing.size; },
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, String(value)); },
    removeItem: (key: string) => { backing.delete(key); },
  };
  setGlobal('document', { getElementById: () => null });
  setGlobal('window', { location: { search: '?world=copper-metropolis' } });
  setGlobal('localStorage', sharedLocalStorage);
  setGlobal('indexedDB', undefined);

  await enterOfflineSpace(async (session, storage) => {
    assert.equal(session.world.slug, 'copper-metropolis');
    assert.ok(storage);
    assert.equal(storage.getItem('space.backpack.v10.pb'), null);
    storage.setItem('space.backpack.v10.pb', 'offline-backpack');
    await session.player_position_remote.save({ x_cm: 1000, y_cm: 2000, z_cm: 3000, yaw_q15: 0 });
  });

  assert.equal(backing.get('token'), 'site-auth-token');
  assert.equal(backing.get('space.backpack.v10.pb'), 'online-backpack');
  assert.equal(backing.get(`${OFFLINE_STORAGE_KEY_PREFIX}space.backpack.v10.pb`), 'offline-backpack');
  assert.ok(backing.has(`${OFFLINE_STORAGE_KEY_PREFIX}space.offline.position.offline-copper-metropolis-v2`));
});

test('site-hosted offline links preserve world selection and detect site hosting cleanly', () => {
  assert.equal(isSiteHostedOfflineLocation({ hostname: 'entropydrop.com', pathname: '/space/offline/' }), true);
  assert.equal(isSiteHostedOfflineLocation({ hostname: 'localhost', pathname: '/space/offline/' }), true);
  assert.equal(isSiteHostedOfflineLocation({ hostname: 'v6p9d9t4.ssl.hwcdn.net', pathname: '/html/123/index.html' }), false);
  assert.equal(
    offlineWorldHref('copper-metropolis', 'https://entropydrop.com/space/offline/?world=nature&token=secret#frag'),
    'https://entropydrop.com/space/offline/?world=copper-metropolis',
  );
});

function makeEdsz(zoneX: number, zoneZ: number, seed: number, version: number, sampleSize: number) {
  const axis = 512 / sampleSize;
  const recordCount = axis * axis;
  const recordsLen = recordCount * 8;
  const sizes = [1, 2, 4, 8, 16, 32, 64].filter(size => size >= sampleSize);
  const vxlLen = 8 + sizes.length * 8;
  const bytes = new Uint8Array(32 + recordsLen + 4 + vxlLen);
  const view = new DataView(bytes.buffer);
  bytes.set([69, 68, 83, 90, 7, sampleSize, 32, 8]);
  view.setUint16(8, zoneX, true);
  view.setUint16(10, zoneZ, true);
  view.setInt32(12, seed, true);
  view.setUint32(16, version, true);
  view.setBigUint64(20, 0n, true);
  view.setUint32(28, recordCount, true);
  let offset = 32 + recordsLen + 4;
  bytes.set([0x56, 0x58, 0x4c, 0x37, sizes.length, 0, 0, 0], offset);
  offset += 8;
  for (const cellSize of sizes) {
    bytes[offset] = cellSize;
    view.setUint32(offset + 4, 0, true);
    offset += 8;
  }
  const digest = `${zoneX.toString(16).padStart(2, '0')}${zoneZ.toString(16).padStart(2, '0')}${sampleSize.toString(16).padStart(2, '0')}`.padEnd(64, 'a');
  return { sampleSize, digest, byteLength: bytes.byteLength, bytes };
}

test('local distant terrain bakes closest zones first without network calls, restores from disk cache, and clears cleanly', async () => {
  const blobs = new Map<string, Uint8Array>();
  const manifests = new Map<string, string>();
  let count = 0, saved!: () => void;
  const persisted = new Promise<void>(resolve => { saved = resolve; });
  const cache: SurfaceByteCache = {
    async get(digest) { return blobs.get(digest)?.slice(); },
    async put(digest, bytes) { blobs.set(digest, bytes.slice()); },
    async remove(digest) { blobs.delete(digest); },
    async getManifest(key) { return manifests.get(key); },
    async putManifest(key, manifest) {
      manifests.set(key, manifest);
      if (++count === 2) saved();
    },
    async clearWorldSnapshots(key, digests) {
      manifests.delete(key);
      for (const digest of digests) blobs.delete(digest);
    },
  };

  const bakedOrder: Array<[number, number]> = [];
  let pendingRespond: (() => void) | null = null;
  let terminated = 0;
  let clock = 1_000;
  const createWorker = (): LocalDistantWorkerLike => {
    const fakeWorker: LocalDistantWorkerLike = {
      onmessage: null,
      onerror: null,
      postMessage(req) {
        bakedOrder.push([req.zoneX, req.zoneZ]);
        pendingRespond = () => {
          const levels = [2, 4, 8, 16, 32, 64].map(size => {
            const level = makeEdsz(req.zoneX, req.zoneZ, req.seed, req.version, size);
            return size === 2 ? { ...level, bytes: new Blob([level.bytes]) } : level;
          });
          fakeWorker.onmessage?.({ data: { requestId: req.requestId, zoneX: req.zoneX, zoneZ: req.zoneZ, levels } } as MessageEvent);
        };
      },
      terminate() { terminated++; },
    };
    return fakeWorker;
  };

  const remote = createLocalDistantTerrainRemote(42, 3, {
    byteCache: cache,
    createWorker,
    yieldMs: 0,
    now: () => clock,
  });

  // Initial overviewOnly entry does not block when cache is cold, and starts baking closest zone (16, 2).
  const initialInstalled: any[] = [];
  const first = await remote.loadAll(zone => initialInstalled.push(zone), undefined, {
    overviewOnly: true,
    getZoneDemand: (x, z) => ({ sampleSize: 64, priority: Math.hypot(x - 16, z - 2) }),
  });
  assert.equal(first.loaded, 0);
  assert.deepEqual(bakedOrder, [[16, 2]]);

  // Complete first zone bake -> next poll installs it at 2m detail within budget.
  pendingRespond!();
  const secondInstalled: any[] = [];
  await remote.loadAll(zone => secondInstalled.push(zone), undefined, {
    getDataBudgetBytes: () => 32 * 1024 * 1024,
    getZoneDemand: (x, z) => ({ sampleSize: x === 16 && z === 2 ? 2 : 64, priority: Math.hypot(x - 16, z - 2) }),
  });
  assert.equal(secondInstalled.length, 1);
  assert.equal(secondInstalled[0].zoneX, 16);
  assert.equal(secondInstalled[0].zoneZ, 2);
  assert.equal(secondInstalled[0].sampleSize, 2);

  // If distant terrain polling pauses (e.g., disabled in Settings), worker stops cleanly instead of burning CPU.
  clock += 10_000;
  pendingRespond!();
  assert.ok(terminated >= 1);

  // Both bakes must finish their asynchronous Blob reads and manifest commits.
  await persisted;

  // A fresh session immediately restores the previously cached zone from IndexedDB on entry.
  const restoredRemote = createLocalDistantTerrainRemote(42, 3, {
    byteCache: cache,
    createWorker,
    yieldMs: 0,
    now: () => clock,
  });
  const restored: any[] = [];
  await restoredRemote.loadAll(zone => restored.push(zone), undefined, {
    overviewOnly: true,
    getZoneDemand: (x, z) => ({ sampleSize: 64, priority: Math.hypot(x - 16, z - 2) }),
  });
  assert.ok(restored.some(zone => zone.zoneX === 16 && zone.zoneZ === 2 && zone.sampleSize === 64));

  // Clearing local cache removes persisted blobs and manifest for this world.
  await restoredRemote.clearCache?.();
  assert.equal(manifests.size, 0);
  assert.equal(blobs.size, 0);
});

test('Astra warms four districts at the requested detail even without browser storage', async () => {
  const cache: SurfaceByteCache = {
    async get() { return undefined; },
    async put() {}, async remove() {},
  };
  const requested: string[] = [];
  const remote = createLocalDistantTerrainRemote(42,17,{
    byteCache: cache, yieldMs: 0,
    createWorker() {
      const worker: LocalDistantWorkerLike = {
        onmessage: null, onerror: null, terminate() {},
        postMessage(req) {
          const { requestId, zoneX, zoneZ, seed, version } = req;
          requested.push(zoneX + ',' + zoneZ);
          if (requested.length > 4) return;
          const sizes = zoneX === 15 ? [1,2,4,8,16,32,64] : [2,4,8,16,32,64];
          const levels = sizes.map(n => makeEdsz(zoneX,zoneZ,seed,version,n));
          queueMicrotask(() => worker.onmessage?.({ data: { requestId, zoneX, zoneZ, levels } } as MessageEvent));
        },
      };
      return worker;
    },
  });
  const installed: number[][] = [];
  try {
    await remote.loadAll(zone => installed.push([zone.zoneX,zone.zoneZ,zone.sampleSize ?? 0]), undefined, {
      overviewOnly: true,
      getDataBudgetBytes: () => 6*1024*1024,
      getZoneDemand: (x,z) => ({ sampleSize: x === 15 ? 1 : 2, priority: Math.hypot(x-16,z-2) }),
    });
    assert.deepEqual(requested.slice(0,4), ['15,1','15,2','14,1','14,2']);
    assert.deepEqual(installed, [[15,1,1],[15,2,1],[14,1,2],[14,2,2]]);
  } finally {
    await remote.clearCache?.();
  }
});

test('Astra restores a graded skyline outside the four arrival zones without a full-detail cache read', async () => {
  // The first load represents a return to the orchard from the high pass.
  // The four immediate zones are surrounded by previously baked terrain.
  const zones = [
    [15,1,0], [15,2,0], [14,1,421], [14,2,421],
    [15,0,440], [14,0,860], [13,0,1160], [10,2,2550], [0,0,7000],
  ];
  const distances = new Map(zones.map(([x,z,d]) => [x + ',' + z, d]));
  const blobs = new Map<string, Uint8Array>();
  const manifest = JSON.stringify({ version: 1, seed: 42, generator_version: 17,
    zones: zones.map(([x,z]) => {
      const [source,...lods] = [2,4,8,16,32,64].map(sample_size => {
        const { digest, bytes } = makeEdsz(x,z,42,17,sample_size);
        blobs.set(digest,bytes);
        return { sample_size, digest, byte_length: bytes.byteLength };
      });
      return { zone_x: x, zone_z: z, ...source, lods };
    }),
  });
  const reads: string[] = [];
  const cache: SurfaceByteCache = {
    async getManifest() { return manifest; },
    async get(digest) { reads.push(digest); return blobs.get(digest)?.slice(); },
    async put() {}, async remove() {},
  };
  const run = async (budget: number) => {
    const remote = createLocalDistantTerrainRemote(42,17,{
      byteCache: cache, entry: {x: 8192.5, z: 1024.5},
      createWorker: () => ({ onmessage: null, onerror: null, postMessage() {}, terminate() {} }),
    });
    const installed = new Map<string,number>();
    const demand = (x: number, z: number) =>
      ({ sampleSize: 2, priority: distances.get(x + ',' + z) ?? 8000 });
    try {
      await remote.loadAll(zone => installed.set(zone.zoneX + ',' + zone.zoneZ, zone.sampleSize ?? 0), undefined, {
        overviewOnly: true, getDataBudgetBytes: () => budget, getZoneDemand: demand,
      });
      return zones.map(([x,z]) => installed.get(x + ',' + z));
    } finally {
      await remote.clearCache?.();
    }
  };
  assert.deepEqual(await run(6*1024*1024), [2,2,2,2,4,8,16,32,64]);
  assert.equal(reads.length,zones.length);
  assert.deepEqual(await run(0), zones.map(() => 64));
  // Eviction of the desired 8 m level falls back to the next coarser level.
  blobs.delete(makeEdsz(14,0,42,17,8).digest);
  assert.deepEqual(await run(6*1024*1024), [2,2,2,2,4,16,16,32,64]);
});

test('review: a failing distant zone does not starve the other zones', async () => {
  let worker!: LocalDistantWorkerLike;
  const sent: Array<{ requestId: number; zoneX: number; zoneZ: number }> = [];
  const remote = createLocalDistantTerrainRemote(42, 3, {
    yieldMs: 0, byteCache: {} as SurfaceByteCache,
    createWorker() {
      worker = { onmessage: null, onerror: null, postMessage(req) { sent.push(req); }, terminate() {} };
      return worker;
    },
  });
  await remote.loadAll(() => {});
  assert.ok(sent.length > 0);
  for (let i = 0; i < 5; i++) {
    const current = sent.at(-1)!;
    if (current.zoneX !== sent[0].zoneX || current.zoneZ !== sent[0].zoneZ) break;
    worker.onmessage?.({ data: { ...current, error: 'simulated failure' } } as MessageEvent);
  }
  assert.ok(sent.some(q => q.zoneX !== sent[0].zoneX || q.zoneZ !== sent[0].zoneZ));
});

test('a restored offline page resumes baking and ignores the previous worker', async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const page = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: page });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const workers: LocalDistantWorkerLike[] = [];
  const sent: number[] = [];
  const remote = createLocalDistantTerrainRemote(42, 3, {
    byteCache: {} as SurfaceByteCache, yieldMs: 0,
    createWorker() {
      const w: LocalDistantWorkerLike = {
        onmessage: null, onerror: null, postMessage(req) { sent.push(req.requestId); }, terminate() {},
      };
      workers.push(w);
      return w;
    },
  });
  await remote.loadAll(() => {});
  const old = workers[0].onmessage!;
  for (let i = 0; i < 2; i++) {
    page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    page.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  }
  old({ data: { requestId: sent[0], error: 'late error' } } as MessageEvent);
  assert.equal(workers.length, 3);
  assert.deepEqual(sent, [1, 2, 3]);
  page.dispatchEvent(new Event('pagehide'));
});

test('repeated worker crashes pause distant terrain until cache reset', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  const remote = createLocalDistantTerrainRemote(42, 3, {
    byteCache: {} as SurfaceByteCache, yieldMs: 0,
    createWorker() { attempts++; throw new Error('worker unavailable'); },
  });
  await remote.loadAll(() => {});
  for (const ms of [500, 1000, 2000]) t.mock.timers.tick(ms);
  assert.equal(attempts, 4);
  t.mock.timers.tick(60000);
  assert.equal((await remote.loadAll(() => {})).generationPaused, true);
  assert.equal(attempts, 4);
  await remote.clearCache!();
  assert.equal((await remote.loadAll(() => {})).generationPaused, undefined);
  assert.equal(attempts, 5);
});
