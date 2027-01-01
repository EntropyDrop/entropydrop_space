import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as yieldTask } from 'node:timers/promises';
import { createSpaceSurfaceSnapshotRemote, type SurfaceZoneSnapshot } from '../src/bootstrap/SpaceSurfaceSnapshot.ts';
import type { SurfaceByteCache } from '../src/bootstrap/SurfaceDiskCache.ts';
import { selectSurfaceLevels } from '../src/bootstrap/SurfaceRefinement.ts';
import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';

test('optional Ultra source detail yields to the base view including after a move or budget cut', () => {
  const available = [64, 32, 16, 8, 4, 2, 1].map((sample_size, byte_length) => ({ sample_size, byte_length }));
  for (const version of [3, TERRAIN_GENERATOR_ASTRA]) {
    const plan = (budget: number, previous?: { sampleSize: number }) => {
      const levels = selectSurfaceLevels([
        { key: 'near', available, demand: { sampleSize: 1, baseSampleSize: 1, priority: 5 } },
        { key: 'far', available, demand: { sampleSize: 8, baseSampleSize: 16, priority: 900 }, previous },
      ], budget, version);
      return [levels.get('near')!.sample_size, levels.get('far')!.sample_size];
    };
    assert.deepEqual(plan(8), [1, 16]);
    assert.deepEqual(plan(9), [1, 8]);
    assert.deepEqual(plan(8, { sampleSize: 8 }), [1, 16]);
    assert.deepEqual(plan(8, { sampleSize: 1 }), [1, 16]);
    assert.deepEqual(plan(0), [64, 64]);
  }
});

test('Ultra keeps current detail ahead of old sources and never reloads an intermediate level for retention', () => {
  const available = [64, 32, 16, 8, 4, 2, 1].map((sample_size, byte_length) => ({ sample_size, byte_length }));
  const requests = [
    { key: 'old', available, demand: { sampleSize: 8, baseSampleSize: 8, priority: 500 }, previous: { sampleSize: 1 } },
    { key: 'view', available, demand: { sampleSize: 4, baseSampleSize: 8, priority: 600 } },
    { key: 'distant', available, demand: { sampleSize: 8, baseSampleSize: 8, priority: 1400 }, previous: { sampleSize: 4 } },
  ];
  const plan = (budget: number) => {
    const levels = selectSurfaceLevels(requests, budget, 3);
    return requests.map(({ key }) => levels.get(key)!.sample_size);
  };
  assert.deepEqual(plan(9), [8, 8, 8]);
  assert.deepEqual(plan(10), [8, 4, 8], 'the requested level beats the old source at a shorter distance');
  assert.deepEqual(plan(11), [8, 4, 4], 'retain the larger projected cells first');
  assert.deepEqual(plan(13), [8, 4, 4], 'spare bytes do not justify reading a 2 m file for the old source');
  assert.deepEqual(plan(14), [1, 4, 4]);
  requests[0].available = available.slice(0, -1);
  assert.deepEqual(plan(14), [8, 4, 4], 'an unavailable level cannot be retained');
});

test('a four-district crossing keeps installed far sources but defers new ones under pressure', () => {
  const near = Array.from({ length: 4 }, (_, i) => ({
    key: String(i), demand: { sampleSize: 32, baseSampleSize: 32, priority: i },
    available: [{ sample_size: 64, byte_length: 2 }, { sample_size: 32, byte_length: 12 }],
  }));
  const plan = (budget: number, sampleSize: number) => {
    const levels = selectSurfaceLevels([...near, {
      key: 'far', demand: { sampleSize: 32, baseSampleSize: 64, priority: 900 },
      available: [{ sample_size: 64, byte_length: 2 }, { sample_size: 32, byte_length: 3 }],
      previous: { sampleSize },
    }], budget, 2);
    for (const { key } of near) assert.equal(levels.get(key)!.sample_size, 32);
    return levels.get('far')!.sample_size;
  };
  assert.equal(plan(42, 64), 64);
  assert.equal(plan(42, 32), 32);
  assert.equal(plan(40, 32), 64);
  assert.equal(plan(56, 64), 32);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}

function fixture() {
  const saved = new Map<string, Uint8Array>(), manifests = new Map<string, string>();
  const payloads = new Map<string, Uint8Array>(), requests: string[] = [];
  const cacheModes: (RequestCache | undefined)[] = [];
  const cache: SurfaceByteCache = {
    async get(key) { return saved.get(key)?.slice(); },
    async put(key, bytes) { saved.set(key, bytes.slice()); },
    async remove(key) { saved.delete(key); },
    async getManifest(key) { return manifests.get(key); },
    async putManifest(key, value) { manifests.set(key, value); },
  };
  const zone = (x: number, revision: number) => {
    const level = (size: number) => {
      const count = (512 / size) ** 2, bytes = new Uint8Array(32 + count * 5);
      bytes.set([0x45, 0x44, 0x53, 0x5a, 4, size, 32, 5]);
      const view = new DataView(bytes.buffer);
      view.setUint16(8, x, true);
      view.setInt32(12, 20260827, true);
      view.setUint32(16, 1, true);
      view.setBigUint64(20, BigInt(revision), true);
      view.setUint32(28, count, true);
      for (let offset = 32; offset < bytes.length; offset += 5) {
        view.setUint16(offset, 136, true);
        bytes.set([113, 143, 97], offset + 2);
      }
      const url = `/zones/${x}/${revision}/${size}`;
      payloads.set(url, bytes);
      return { sample_size: size, url, byte_length: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex') };
    };
    return { zone_x: x, zone_z: 0, revision, source_terrain_revision: revision,
      ...level(2), lods: [level(16), level(64)] };
  };
  const manifest = (revisions = [7, 7]) => ({ schema_version: 5, samples_per_chunk_axis: 8,
    zone_size_chunks: 32, width_chunks: revisions.length * 32, length_chunks: 32, complete: true,
    zones: revisions.map((revision, x) => zone(x, revision)) });
  let respond = async () => Response.json(manifest());
  let downloadsFail = false;
  const create = (url = '/manifest', seed = 20260827, version = 1, origin = 'https://api.entropydrop.com') =>
    createSpaceSurfaceSnapshotRemote(origin, 'token', url, seed, version, (async (input, init) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      cacheModes.push(init?.cache);
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer token');
      if (!path.startsWith('/zones/')) {
        assert.equal(init?.cache, 'no-store');
        return respond();
      }
      if (downloadsFail) throw new Error('download offline');
      return new Response(payloads.get(path)!.slice().buffer);
    }) as typeof fetch, cache);
  const options = { getZoneDemand: (x: number) => ({ sampleSize: 16, priority: x }) };
  return { saved, manifests, cache, requests, cacheModes, manifest, create, options,
    setResponse(next: () => Promise<Response>) { respond = next; },
    failDownloads() { downloadsFail = true; },
    async warm() {
      await create().loadAll(() => {}, undefined, options);
      await yieldTask();
      requests.length = 0;
    } };
}

test('entry installs last-good overviews while an incomplete rebuild and fine LODs stay in the background', async () => {
  const f = fixture();
  const updating = { ...f.manifest(), complete: false };
  f.setResponse(async () => Response.json(updating));
  const remote = f.create();
  const sizes: number[] = [];
  const install = (zone: SurfaceZoneSnapshot) => { sizes.push(zone.sampleSize!); };
  assert.deepEqual(await remote.loadAll(install, undefined, { ...f.options, overviewOnly: true }),
    { loaded: 2, coverageComplete: true, complete: false });
  await yieldTask();
  assert.equal(JSON.parse([...f.manifests.values()][0]).complete, false, 'full last-good coverage is cacheable');
  assert.deepEqual(sizes, [64, 64]);
  assert.deepEqual([...f.requests].sort(), ['/manifest', '/zones/0/7/64', '/zones/1/7/64']);

  f.setResponse(async () => Response.json(f.manifest([7, 8])));
  const result = await remote.loadAll(install, undefined, f.options);
  assert.deepEqual(result, { loaded: 2, coverageComplete: true, complete: true });
  assert.deepEqual(sizes, [64, 64, 16, 16]);
  assert.ok(f.requests.includes('/zones/1/8/16'));
});

test('a timed-out manifest request can be retried on the next poll', async t => {
  const deadline = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  let requests = 0;
  const remote = createSpaceSurfaceSnapshotRemote('https://api.entropydrop.com', 'token', '/manifest', 1, 1,
    async (_url, init) => {
      if (++requests === 1) {
        assert.equal(init?.signal, deadline.signal);
        return new Promise((_resolve, reject) => init.signal!.addEventListener('abort',
          () => reject(init.signal!.reason), { once: true }));
      }
      return Response.json({ schema_version: 7, samples_per_chunk_axis: 16, zone_size_chunks: 32,
        width_chunks: 32, length_chunks: 32, complete: false, zones: [] });
    });
  const first = remote.loadAll(() => {});
  deadline.abort(new DOMException('Fixture timeout', 'TimeoutError'));
  await assert.rejects(first, /Fixture timeout/);
  assert.deepEqual(await remote.loadAll(() => {}), { loaded: 0, coverageComplete: false, complete: false });
  assert.equal(requests, 2);
});

test('cancelled entry releases a held cache read and lets the background publish missing zones', async () => {
  const f = fixture();
  const held = deferred<Uint8Array | undefined>();
  const started = deferred<void>();
  f.cache.get = () => { started.resolve(); return held.promise; };
  const remote = f.create(), controller = new AbortController();
  const entering = remote.loadAll(() => assert.fail('cancelled overview cannot publish'), undefined, {
    ...f.options, overviewOnly: true, signal: controller.signal,
  });
  await started.promise;
  const reason = new DOMException('Fixture deadline', 'TimeoutError');
  controller.abort(reason);
  await assert.rejects(entering, error => error === reason);
  f.cache.get = async () => undefined;
  const result = await remote.loadAll(() => {}, undefined, f.options);
  assert.equal(result.coverageComplete, true);
  held.resolve(undefined);
});

test('clearing the world cache drains pending writes and reloads the same digests from the network', async () => {
  const f = fixture(), held = deferred<Response>();
  f.setResponse(() => held.promise);
  const remote = f.create();
  let cleared = false;
  f.cache.clearWorldSnapshots = async (key, digests) => {
    assert.equal(f.manifests.has(key), true, 'previous manifest write finished before clearing');
    assert.equal(digests.size, 6);
    assert.ok(f.saved.size > 0, 'previous snapshot writes have also settled');
    f.manifests.delete(key);
    // Keep the payloads as if another world had a manifest referencing them.
    f.requests.length = 0;
    f.cacheModes.length = 0;
    cleared = true;
  };
  const initial = remote.loadAll(() => {}, undefined, f.options);
  const clear = remote.clearCache!();
  assert.equal(remote.clearCache!(), clear);
  const modes: number[] = [];
  const refreshed = remote.loadAll(zone => {
    assert.equal(cleared, true);
    modes.push(zone.sampleSize!);
  }, () => assert.fail('drawn terrain is retained until replacement'), f.options);
  assert.equal(cleared, false);
  held.resolve(Response.json(f.manifest()));
  f.setResponse(async () => Response.json(f.manifest()));
  await initial;
  await clear;
  assert.equal((await refreshed).complete, true);
  assert.deepEqual(modes.sort((a, b) => a - b), [16, 16, 64, 64]);
  assert.deepEqual(f.cacheModes, ['no-store', 'reload', 'reload', 'reload', 'reload']);
});

test('cached LOD enters before a held version check, then replaces only changed zones', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const response = deferred<Response>();
  f.setResponse(() => response.promise);
  const remote = f.create(), seen: string[] = [];
  let firstPassDone = false;
  const first = remote.loadAll(zone => {
    assert.equal(firstPassDone, false, 'entry callbacks must not be used by later background work');
    seen.push(`${zone.zoneX}:${zone.sourceTerrainRevision}:${zone.sampleSize}`);
  }, undefined, { getZoneDemand: x => ({ sampleSize: 2, priority: x }) });
  assert.equal(remote.loadAll(() => assert.fail('concurrent loads must coalesce')), first);
  const result = await first;
  firstPassDone = true;
  assert.equal(result.complete, true);
  assert.equal(result.revalidating, true);
  assert.deepEqual(seen.sort(), ['0:7:16', '0:7:64', '1:7:16', '1:7:64']);
  assert.deepEqual(f.requests, ['/manifest'], 'missing fine cache must not download stale URLs');
  response.resolve(Response.json(f.manifest([8, 7])));
  await yieldTask();
  const updates: string[] = [];
  await remote.loadAll(zone => updates.push(`${zone.zoneX}:${zone.sourceTerrainRevision}:${zone.sampleSize}`),
    undefined, f.options);
  assert.deepEqual(updates, ['0:8:16'], 'replacement retains detail and leaves unchanged zones installed');
  assert.deepEqual(f.requests, ['/manifest', '/zones/0/8/16']);
  await remote.loadAll(() => assert.fail('settled LOD must not reinstall'), undefined, f.options);
  assert.equal(f.requests.length, 2);
});

test('unchanged background versions reuse all cached data without downloads or rebuilding', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const remote = f.create();
  assert.equal((await remote.loadAll(() => {}, undefined, f.options)).revalidating, true);
  await yieldTask();
  const result = await remote.loadAll(() => assert.fail('unchanged cache must stay installed'), undefined, f.options);
  assert.deepEqual(result, { loaded: 0, coverageComplete: true, complete: true });
  assert.deepEqual(f.requests, ['/manifest']);
});

test('partial or corrupt caches display available zones and fill holes only from fresh versions', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const old = f.manifest();
  f.saved.delete(old.zones[1].lods[0].digest);
  f.saved.set(old.zones[1].lods[1].digest, new Uint8Array([0]));
  const response = deferred<Response>(), cachedZone = deferred<void>();
  f.setResponse(() => response.promise);
  const remote = f.create(), seen: SurfaceZoneSnapshot[] = [];
  let done = false;
  const loading = remote.loadAll(zone => {
    seen.push(zone);
    if (zone.zoneX === 0 && zone.sampleSize === 16) cachedZone.resolve();
  }, undefined, f.options).then(result => { done = true; return result; });
  await cachedZone.promise;
  await yieldTask();
  assert.equal(done, false, 'a cached manifest alone does not prove complete terrain coverage');
  assert.deepEqual(f.requests, ['/manifest']);
  assert.ok(seen.every(zone => zone.zoneX === 0));
  response.resolve(Response.json(f.manifest([7, 8])));
  assert.equal((await loading).complete, true);
  assert.deepEqual(f.requests, ['/manifest', '/zones/1/8/64', '/zones/1/8/16']);
  assert.ok(seen.filter(zone => zone.zoneX === 1).every(zone => zone.sourceTerrainRevision === 8));
  assert.equal(f.saved.has(old.zones[1].lods[1].digest), false, 'corrupt bytes are removed');
});

test('a cached detail mip can restore coverage even when its overview was evicted', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  for (const zone of f.manifest().zones) f.saved.delete(zone.lods[1].digest);
  const response = deferred<Response>();
  f.setResponse(() => response.promise);
  const remote = f.create(), sizes: number[] = [];
  const result = await remote.loadAll(zone => sizes.push(zone.sampleSize!), undefined, f.options);
  assert.equal(result.complete, true);
  assert.deepEqual(sizes, [16, 16]);
  assert.deepEqual(f.requests, ['/manifest']);
  response.resolve(Response.json(f.manifest()));
});

test('failed revalidation retains cached geometry and a later poll recovers', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const response = deferred<Response>();
  f.setResponse(() => response.promise);
  const remote = f.create();
  assert.equal((await remote.loadAll(() => {}, undefined, f.options)).complete, true);
  response.resolve(new Response('', { status: 503 }));
  await yieldTask();
  const unchanged = () => assert.fail('a failed check must not replace or remove cached terrain');
  await assert.rejects(remote.loadAll(unchanged, unchanged, f.options), /HTTP 503/);
  f.setResponse(async () => Response.json(f.manifest()));
  await remote.loadAll(unchanged, unchanged, f.options);
  await yieldTask();
  await remote.loadAll(unchanged, unchanged, f.options);
  assert.deepEqual(f.requests, ['/manifest', '/manifest']);
});

test('manifest cache is isolated by world, API origin, seed and generator version', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const remotes = [f.create('/another-world'), f.create('/manifest', 99), f.create('/manifest', 20260827, 2),
    f.create('/manifest', 20260827, 1, 'https://other.entropydrop.com')];
  for (const remote of remotes) {
    const response = deferred<Response>();
    f.setResponse(() => response.promise);
    const loading = remote.loadAll(() => assert.fail('unrelated world cache must never render'), undefined, f.options);
    const rejected = assert.rejects(loading, /HTTP 403/);
    await yieldTask();
    response.resolve(new Response('', { status: 403 }));
    await rejected;
  }
});

test('invalid or unavailable manifest storage falls back to authenticated network loading', async () => {
  const f = fixture();
  await f.warm();
  for (const value of ['{broken', '{}']) {
    for (const key of f.manifests.keys()) f.manifests.set(key, value);
    assert.equal((await f.create().loadAll(() => {}, undefined, f.options)).complete, true);
  }
  f.cache.getManifest = async () => { throw new Error('storage disabled'); };
  f.cache.putManifest = async () => { throw new Error('quota'); };
  assert.equal((await f.create().loadAll(() => {}, undefined, f.options)).complete, true);
});

test('failed replacements preserve the previous disk manifest for the next entry', { timeout: 5000 }, async () => {
  const f = fixture();
  await f.warm();
  const savedManifests = [...f.manifests];
  f.setResponse(async () => Response.json(f.manifest([8, 7])));
  f.failDownloads();
  const remote = f.create();
  assert.equal((await remote.loadAll(() => {}, undefined, f.options)).revalidating, true);
  await yieldTask();
  await assert.rejects(remote.loadAll(() => assert.fail('failed replacement must not publish'), undefined, f.options),
    /download offline/);
  assert.deepEqual([...f.manifests], savedManifests);
  const response = deferred<Response>();
  f.setResponse(() => response.promise);
  const seen: number[] = [];
  assert.equal((await f.create().loadAll(zone => seen.push(zone.sourceTerrainRevision), undefined, f.options)).complete, true);
  assert.ok(seen.every(revision => revision === 7));
  response.resolve(new Response('', { status: 503 }));
});
