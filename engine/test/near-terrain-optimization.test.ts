import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { World } from '../src/voxel/World.ts';
import { Chunk } from '../src/voxel/Chunk.ts';
import { NearTerrainBatches } from '../src/render/NearTerrainBatches.ts';
import { TerrainHandoff } from '../src/render/TerrainHandoff.ts';
import { cullChunks, getWorldProjection, setWorldProjection } from '../src/torus/TorusWorld.ts';

function emptyResult(world: any, job: any) {
  return terrainResult(world, job, new Chunk(job.cx, job.cz, null));
}

function terrainResult(world: any, job: any, chunk: Chunk) {
  return { ok: true, type: 'generate', requestId: job.requestId, cx: job.cx, cz: job.cz,
    blocks: chunk.blocks, terrainColors: chunk.colors, terrainMaterials: chunk.materials,
    hasUserEdits: false, terrainDetails: chunk.terrainDetails, mesh: world.mesher.buildChunkMeshData(chunk) };
}

test('prefetch queues release both materials when an invisible chunk is evicted', () => {
  const batches = new NearTerrainBatches(new THREE.Group()), handoff = new TerrainHandoff();
  const root = new THREE.Group(), mesh = new THREE.Mesh(new THREE.BufferGeometry(), new MeshStandardNodeMaterial());
  root.add(mesh); root.visible = false;
  handoff.enabled.value = true;
  handoff.hook(root);
  const draw = handoff.getPrefetchDraw(root);
  assert.ok(draw && draw.masked !== draw.opaque);
  batches.add(root, draw);
  batches.sync(17);
  const pending = root.parent!.userData.terrainPrefetch;
  assert.equal(pending.cameraId, 17);
  assert.equal(pending.masked.get(root), draw);
  assert.equal(root.visible, false);
  batches.remove(root);
  assert.equal(pending.masked.size, 0);
  assert.equal(pending.nextOpaque, undefined);
  handoff.texture.dispose();
});

test('the initial hidden strip honors the selected mode before the first handoff update', () => {
  for (const enabled of [true, false]) {
    const world = new World(new THREE.Scene()) as any;
    world.setDistantSurfaceEnabled(enabled);
    world.setRenderDistance(3, 3); world.updateChunksAround(0, 0, false);
    const job = { type: 'generate', key: '4,0', cx: 4, cz: 0 };
    const chunk = new Chunk(job.cx, job.cz, null);
    chunk.setLocalBlock(1, 1, 1, 1);
    world.completedTerrainWorkerJobs.push({ job, result: terrainResult(world, job, chunk) });
    assert.ok(world.publishCompletedTerrainWorkerJob());
    const mesh = world.getChunk(4, 0).mesh;
    assert.equal(mesh.visible, false);
    assert.equal(!!mesh.parent.userData.terrainPrefetch?.masked.has(mesh), enabled);
  }
});

test('prefetch stays hidden and preserves far ownership until activation; cached mesh is reused', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3, 3); world.updateChunksAround(0, 0, false);
  const job = { type: 'generate', key: '4,0', cx: 4, cz: 0 };
  world.completedTerrainWorkerJobs.push({ job, result: emptyResult(world, job) });
  assert.equal(world.publishCompletedTerrainWorkerJob(), true);
  const chunk = world.getChunk(4, 0), mesh = chunk.mesh;
  assert.equal(mesh.visible, false);
  assert.equal(world.distantSurface.handoff.data[8], 0);
  world.processPendingChunkEvictions(performance.now(), Infinity);
  assert.equal(world.getNearTerrainStreamingStats().cachedChunks, 1);
  world.updateChunksAround(16, 0, false);
  assert.equal(world.getChunk(4, 0).mesh, mesh);
  assert.equal(mesh.visible, true);
  assert.equal(world.getNearTerrainStreamingStats().cacheHits, 1);
  world.updateChunksAround(1600, 0, false);
  world.distantSurface.handoff.advance(performance.now() + 1000);
  world.processPendingChunkEvictions(performance.now(), Infinity);
  assert.equal(world.getChunk(4, 0), null);
  assert.equal(world.getNearTerrainStreamingStats().cacheBytes, 0);
});

test('cache budget and authoritative window bound speculative residency at the torus seam', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3, 3);
  world.setTerrainDataWindow({ centerChunkX: 0, centerChunkZ: 0, radiusChunks: 3 });
  world.updateChunksAround(0, 0, false);
  assert.equal(world.streamCandidateKeys.size, 49);
  assert.equal(world.streamCandidateKeys.has('1023,127'), true);
  assert.equal(world.streamCandidateKeys.has('4,0'), false);
  world.setTerrainDataWindow(null); world.updateChunksAround(0, 0, false);
  world.setNearTerrainStreamingOptions({ cacheMiB: 0 });
  const job = { type: 'generate', key: '4,0', cx: 4, cz: 0 };
  world.completedTerrainWorkerJobs.push({ job, result: emptyResult(world, job) });
  world.publishCompletedTerrainWorkerJob();
  world.processPendingChunkEvictions(performance.now(), Infinity);
  assert.equal(world.getChunk(4, 0), null);
  assert.equal(world.getNearTerrainStreamingStats().cacheBytes, 0);
});

function pool(t: any) {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3); world.updateChunksAround(0, 0, false);
  const workers: any[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete (globalThis as any).window; });
  t.mock.method(globalThis, 'Worker', function () {
    const worker: any = { requests: [], postMessage(request: any) { this.requests.push(request); }, terminate() { this.terminated = true; } };
    workers.push(worker); return worker;
  } as any);
  world.setNearTerrainStreamingOptions({ workers: 2 });
  world.updateChunksAround(0, 0, false); world.dispatchTerrainWorkerJob();
  assert.equal(workers.length, 1, 'warm one worker before starting the second module load');
  const first = world.getTerrainWorkerJob(workers[0]);
  workers[0].onmessage({ data: emptyResult(world, first) });
  world.publishCompletedTerrainWorkerJob();
  for (const worker of workers) worker.requests.length = 0;
  for (const worker of workers) {
    const job = world.getTerrainWorkerJob(worker);
    if (job) worker.requests.push({ cx: job.cx, cz: job.cz });
  }
  return { world, workers };
}

test('two workers run distinct jobs, accept reverse completion and bound total queue to four', t => {
  const { world, workers } = pool(t);
  assert.equal(workers.length, 2);
  assert.equal(world.inFlightTerrainJobs.length, 2);
  for (let i = 0; i < 4; i++) {
    const worker = [...workers].reverse().find(w => world.getTerrainWorkerJob(w));
    const job = world.getTerrainWorkerJob(worker);
    worker.onmessage({ data: emptyResult(world, job) });
    assert.ok(world.inFlightTerrainJobs.length + world.completedTerrainWorkerJobs.length <= 4);
  }
  const requests = workers.flatMap(w => w.requests);
  assert.equal(requests.length, 4);
  assert.equal(new Set(requests.map(r => `${r.cx},${r.cz}`)).size, 4);
  assert.equal(world.completedTerrainWorkerJobs.length, 4);
  world.processInteractiveTerrainWork();
  assert.equal(world.chunks.size, 2);
  assert.equal(workers.flatMap(w => w.requests).length, 5);
});

test('failure retires only one worker and preserves the other in-flight result', t => {
  t.mock.method(console, 'warn', () => {});
  const { world, workers } = pool(t);
  const survivorJob = world.getTerrainWorkerJob(workers[1]);
  workers[0].onerror({ message: 'test failure' });
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[1].terminated, undefined);
  workers[1].onmessage({ data: emptyResult(world, survivorJob) });
  assert.equal(world.publishCompletedTerrainWorkerJob(), true);
  assert.ok(world.getChunk(survivorJob.cx, survivorJob.cz)?.mesh);
});

test('near command groups preserve transforms, invalidate visibility/materials and leave transparency globally sorted', () => {
  const root = new THREE.Group(), batches = new NearTerrainBatches(root), chunk = new THREE.Group();
  const geometry = new THREE.BoxGeometry(), material = new THREE.MeshBasicMaterial();
  const leaf = new THREE.Mesh(geometry, material); chunk.add(leaf); chunk.position.set(64, 0, 32);
  batches.add(chunk); root.updateMatrixWorld(true);
  const matrix = leaf.matrixWorld.clone(), region: any = chunk.parent;
  batches.sync(); const version = region.version;
  batches.sync(); assert.equal(region.version, version);
  chunk.visible = false; batches.sync(); assert.equal(region.version, version + 1);
  material.needsUpdate = true; batches.sync(); assert.equal(region.version, version + 2);
  batches.setEnabled(false); root.updateMatrixWorld(true); assert.equal(chunk.parent, root);
  assert.deepEqual(leaf.matrixWorld.elements, matrix.elements);
  batches.setEnabled(true); material.transparent = true; batches.sync(); assert.equal(chunk.parent, root);
  material.transparent = false; batches.sync(); assert.equal(chunk.parent, region);
  batches.remove(chunk); assert.equal(chunk.parent, null); assert.equal(batches.getStats().regions, 0);
});

test('offscreen terrain keeps casting shadows and reenters both color bundles on a turn', t => {
  const projection = getWorldProjection();
  t.after(() => setWorldProjection(projection));
  setWorldProjection('flat');
  const camera = new THREE.PerspectiveCamera(70, 1, .1, 1000);
  camera.position.set(8, 20, 8);
  const near = new NearTerrainBatches(new THREE.Group()), micro = new NearTerrainBatches(new THREE.Group());
  const chunk = new THREE.Group(), detail = new THREE.Mesh(), leaf = new THREE.Mesh();
  chunk.add(leaf);
  for (const object of [chunk, detail]) Object.assign(object.userData, { occupiedMinY: 16, occupiedMaxY: 24 });
  near.add(chunk); micro.add(detail);
  const world = { chunks: new Map([['0,3', { cx: 0, cz: 3, mesh: chunk }]]), nearTerrainBatches: near,
    microVoxels: { renderMeshes: new Map([['0,3', detail]]), syncRenderCommands: () => micro.sync() } };
  const tick = (separate = true) => {
    camera.updateMatrixWorld();
    cullChunks(camera, world, true, separate);
  };
  tick();
  const groups = [near.getOpaqueGroup()!, micro.getOpaqueGroup()!];
  const versions = groups.map(group => group.version);
  assert.ok(leaf.castShadow && detail.castShadow && chunk.visible && detail.visible);
  for (const mesh of [chunk, detail]) assert.equal(mesh.userData.shadowOnlyCamera, camera.id);
  tick();
  assert.deepEqual(groups.map(group => group.version), versions);
  camera.rotation.y = Math.PI;
  tick();
  for (const mesh of [chunk, detail]) assert.equal(mesh.userData.shadowOnlyCamera, undefined);
  assert.ok(groups.every((group, i) => group.version > versions[i]));
  assert.ok(leaf.castShadow && detail.castShadow);
  camera.rotation.y = 0; tick(); tick(false);
  for (const mesh of [chunk, detail]) assert.equal(mesh.userData.shadowOnlyCamera, undefined);
});

test('color margins update on separate frames and never postpone a newly visible chunk', t => {
  const projection = getWorldProjection();
  t.after(() => setWorldProjection(projection));
  setWorldProjection('flat');
  const camera = new THREE.OrthographicCamera(-8, 8, 8, -8, .1, 100);
  const terrain = new THREE.Mesh(), detail = new THREE.Mesh();
  for (const mesh of [terrain, detail]) Object.assign(mesh.userData, { occupiedMinY: 0, occupiedMaxY: 8 });
  const world = { chunks: new Map([['1,0', { cx: 1, cz: 0, mesh: terrain }]]),
    microVoxels: { renderMeshes: new Map([['1,0', detail]]) } };
  const tick = (x: number) => {
    camera.position.set(x, 4, 32);
    camera.updateMatrixWorld();
    cullChunks(camera, world, true, true);
    assert.ok(terrain.castShadow && detail.castShadow);
    return [terrain, detail].map(mesh => mesh.visible && mesh.userData.shadowOnlyCamera !== camera.id);
  };
  assert.deepEqual(tick(1), [false, false]);
  // Both boxes are outside the frustum but within its 2 m advance margin.
  assert.deepEqual(tick(5.75), [false, false]);
  assert.deepEqual(tick(5.75), [false, false]);
  assert.deepEqual(tick(5.75), [false, true]);
  assert.deepEqual(tick(9), [true, true], 'the main layer must enter before its next scheduled update');
  assert.deepEqual(tick(1), [false, false]);
});

test('second worker stays available for near demand while the first preloads', t => {
  const { world, workers } = pool(t);
  world.terrainWorkerJob = null; world.extraTerrainWorkers[0].job = null;
  for (const worker of workers) worker.requests.length = 0;
  world.activeChunkKeys = new Set(['0,0', '3,0']);
  world.streamCandidateKeys.add('4,0'); world.streamCandidateKeys.add('4,1');
  world.pendingStreamChunks = [{ cx: 4, cz: 0, distanceSq: 1e6 + 16 }, { cx: 4, cz: 1, distanceSq: 1e6 + 17 }];
  world.dispatchTerrainWorkerJob();
  assert.equal(workers[0].requests.length, 1);
  assert.equal(workers[1].requests.length, 0);
  assert.equal(world.pendingStreamChunks.length, 1);
  world.pendingStreamChunks.unshift({ cx: 3, cz: 0, distanceSq: 9 });
  world.dispatchTerrainWorkerJob();
  assert.equal(workers[1].requests.length, 1);
  assert.equal(workers[1].requests[0].cx, 3);
  assert.equal(world.pendingStreamChunks.length, 1);
});

test('movement prefetch follows a torus crossing, reverses, and keeps near demand first', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3, 3);
  world.updateChunksAround(-16, 0, false);
  world.updateChunksAround(0, 0, false);
  const queued = () => world.pendingStreamChunks.map((c: any) => `${c.cx},${c.cz}`) as string[];
  let keys = queued();
  assert.ok(keys.includes('4,0') && keys.includes('4,127'));
  assert.ok(!keys.includes('1020,0') && !keys.includes('0,4'));
  assert.ok(keys.indexOf('4,0') > keys.indexOf('3,3'));
  world.updateChunksAround(-16, 0, false);
  keys = queued();
  assert.ok(keys.includes('1019,0'));
  assert.ok(!keys.includes('3,0'));
  world.updateChunksAround(102 * 16, 0, false);
  keys = queued();
  assert.ok(keys.includes('98,0') && keys.includes('106,0'), 'teleports resume undirected prefetch');
});

test('speculative dispatch reserves cache bytes, visible demand bypasses this limit', t => {
  const { world, workers } = pool(t);
  world.terrainWorkerJob = null; world.extraTerrainWorkers[0].job = null;
  world.nearCacheLimitBytes = world.estimatedNearChunkBytes;
  world.nearCacheBytes = 1;
  world.pendingStreamChunks = [{ cx: 4, cz: 0, distanceSq: 1e6 + 16 }];
  assert.equal(world.dispatchTerrainWorkerJob(), false);
  assert.equal(world.pendingStreamChunks.length, 1);
  world.pendingStreamChunks.unshift({ cx: 3, cz: 0, distanceSq: 9 });
  world.pendingRemoteChunkUpdates.set('3,0', { revision: 1 });
  assert.equal(world.dispatchTerrainWorkerJob(), false);
  assert.equal(world.pendingStreamChunks[0].cx, 3, 'a temporarily blocked near job keeps its priority');
  world.pendingRemoteChunkUpdates.delete('3,0');
  assert.equal(world.dispatchTerrainWorkerJob(), true);
  assert.equal(world.getTerrainWorkerJob(workers[0]).key, '3,0');
  world.nearCacheBytes = 0;
  world.parallelTerrainPrefetch = true;
  world.dispatchTerrainWorkerJob();
  assert.equal(world.getTerrainWorkerJob(workers[1]).key, '4,0');
});

test('single opaque bundle ignores transparent visibility churn, hides when empty, and keeps retired stats', () => {
  const root = new THREE.Group(), caches = new NearTerrainBatches(root);
  const a = new THREE.Mesh(), b = new THREE.Mesh(), glass = new THREE.Mesh(undefined, new THREE.MeshBasicMaterial({ transparent: true }));
  b.position.x = 128;
  for (const mesh of [a, b, glass]) caches.add(mesh);
  const bundle = a.parent as any;
  assert.equal(b.parent, bundle, 'distant opaque meshes share one command bundle');
  assert.equal(glass.parent, root);
  caches.sync();
  const version = bundle.version;
  glass.visible = false;
  caches.sync();
  assert.equal(bundle.version, version, 'transparent visibility changes do not invalidate the opaque bundle');
  assert.equal(bundle.visible, true);
  a.visible = false; b.visible = false;
  caches.sync();
  assert.equal(bundle.visible, false);
  bundle.userData.commandCacheStats = { recordings: 1, replays: 3 };
  caches.remove(a); caches.remove(b); caches.remove(glass);
  assert.equal(bundle.parent, null);
  assert.deepEqual(caches.getStats(), { enabled: true, regions: 0, recordings: 1, replays: 3 });
});

test('trailing cached chunks behind the player are evicted to make room for forward prefetch', t => {
  const { world, workers } = pool(t);
  world.terrainWorkerJob = null; world.extraTerrainWorkers[0].job = null;
  for (const worker of workers) worker.requests.length = 0;
  const trailing = new Chunk(1020, 0, world);
  trailing.mesh = new THREE.Group();
  trailing.mesh.userData.terrainResidentBytes = world.estimatedNearChunkBytes;
  world.chunks.set('1020,0', trailing);
  world.nearCachedChunks.set('1020,0', world.estimatedNearChunkBytes);
  world.nearCacheBytes = world.estimatedNearChunkBytes;
  world.nearCacheLimitBytes = world.estimatedNearChunkBytes;
  world.activeChunkKeys = new Set(['0,0', '3,0']);
  world.streamCandidateKeys = new Set(['0,0', '3,0', '4,0']);
  world.pendingStreamChunks = [{ cx: 4, cz: 0, distanceSq: 1e6 + 16 }];
  assert.equal(world.dispatchTerrainWorkerJob(), true);
  assert.equal(world.getTerrainWorkerJob(workers[0]).key, '4,0');
  assert.equal(world.chunks.has('1020,0'), false);
  assert.equal(world.nearCachedChunks.size, 0);
});
