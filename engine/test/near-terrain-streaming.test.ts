import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, TERRAIN_GENERATOR_COPPER_METROPOLIS,
  TERRAIN_GENERATOR_SKYWEAVE, TerrainGenerator,
} from '../src/worldgen/TerrainGenerator.ts';
import { World } from '../src/voxel/World.ts';
import { Chunk } from '../src/voxel/Chunk.ts';
import { indexTerrainDetails } from '../src/voxel/TerrainDetailBricks.ts';
import { MicroVoxelLayer, MESH_QUEUE_RESORT_INTERVAL_MS, defaultMicroMeshWorkerCount } from '../src/voxel/MicroVoxelLayer.ts';
import { buildMicroMeshSnapshot, type MicroMeshSnapshot } from '../src/voxel/MicroMeshSnapshot.ts';

class MicroWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  requests: MicroMeshSnapshot[] = [];
  terminated = false;
  postMessage(request: MicroMeshSnapshot, transfer: Transferable[]) {
    this.requests.push(structuredClone(request, { transfer }));
  }
  terminate() { this.terminated = true; }
  complete(index = 0) {
    const request = this.requests.splice(index, 1)[0];
    const mesh = buildMicroMeshSnapshot(request);
    this.onmessage!({ data: structuredClone({ requestId: request.requestId, mesh }, {
      transfer: [mesh.positions.buffer, mesh.normals.buffer, mesh.colors.buffer, mesh.indices.buffer],
    }) });
  }
}

function attachWorker(layer: MicroVoxelLayer) {
  const worker = new MicroWorker();
  (layer as any).attachMeshWorker(worker);
  return worker;
}

function drain(layer: MicroVoxelLayer, worker: MicroWorker) {
  for (let turn = 0; turn < 1000 && layer.dirty; turn++) {
    while (worker.requests.length) worker.complete(worker.requests.length - 1);
    layer.updateMesh();
  }
  assert.equal(layer.dirty, false);
}

function meshData(layer: MicroVoxelLayer) {
  return [...layer.meshChunks].sort(([a], [b]) => a.localeCompare(b)).map(([key, mesh]) => ({
    key, position: mesh.position.toArray(), scale: mesh.scale.toArray(), groups: mesh.geometry.groups,
    positions: mesh.geometry.getAttribute('position').array,
    normals: mesh.geometry.getAttribute('normal').array,
    colors: mesh.geometry.getAttribute('color').array,
    indices: mesh.geometry.index!.array,
  }));
}

test('worker micro meshes match local geometry, materials, vertical boundaries and torus seams', () => {
  const local = new MicroVoxelLayer(), remote = new MicroVoxelLayer();
  for (const layer of [local, remote]) {
    for (const x of [0, 1, 15, 16, 17, 127, 128, 131071]) {
      for (const z of [0, 15, 16, 16383]) for (const y of [0, 15, 16, 31, 2000]) {
        layer.set(x, y, z, (x + y) % 2 ? 0x123456 : 0, null, y % 2);
      }
    }
    // Include a solid volume, not only sparse samples.
    for (let x = 33; x < 47; x++) for (let z = 33; z < 47; z++) {
      for (let y = 1; y < 15; y++) layer.set(x, y, z, 0xff6633);
    }
  }
  local.updateMesh();
  const worker = attachWorker(remote);
  drain(remote, worker);
  assert.deepEqual(meshData(remote), meshData(local));
  assert.equal(remote.getPublishedCollisionColor(15, 15, 15), local.getPublishedCollisionColor(15, 15, 15));
});

test('worker indexing preserves the last write, full-brick lookup and invalid-input fallback', () => {
  const packed = [127, 2047, 127, 0xff123456, 0, 0, 0, 0x01998877];
  for (let i = 511; i >= 0; i--) packed.push(i & 7, i >> 6, (i >> 3) & 7, i);
  packed.push(5, 2, 7, 0xd1123456);
  const input = new Uint32Array(packed);
  const indexed = indexTerrainDetails(input)!;
  assert.deepEqual(input, new Uint32Array(packed));
  assert.deepEqual([...indexed.bricks], [0, 2048, 1, 65535, 2052, 0]);
  const layer = new MicroVoxelLayer();
  assert.equal(layer.setPackedTerrainCells(0, 0, indexed.records, () => true, indexed.bricks), 513);
  for (let i = 0; i < 512; i++) {
    assert.equal(layer.get(i & 7, i >> 6, (i >> 3) & 7), i === 189 ? 0x123456 : i);
  }
  assert.equal(layer.getMaterial(5, 2, 7), 209);
  assert.equal(layer.get(127, 2047, 127), 0x123456);
  assert.equal(layer.materials.size, 1);
  for (const bad of [[], [1, 2, 3], [128, 0, 0, 0], [0, 2048, 0, 0], [0, 0, 128, 0]]) {
    assert.equal(indexTerrainDetails(new Uint32Array(bad)), undefined);
  }
});

test('loading and clearing a corner updates both wrapped halos at the matching height', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  layer.set(-1, 0, 0, 1);
  layer.set(0, 0, -1, 2);
  layer.set(-1, 32, 0, 3);
  drain(layer, worker);
  const neighborFaces = () => ['8191,0,0', '0,1023,0', '8191,0,2'].map(key =>
    layer.meshChunks.get(key)!.geometry.index!.count / 6);
  const bounds = { minX: -.15, maxX: .15, minY: -.01, maxY: .15, minZ: -.15, maxZ: .15 };
  assert.deepEqual(neighborFaces(), [6, 6, 6]);
  const { records, bricks } = indexTerrainDetails(new Uint32Array([0, 0, 0, 4]))!;
  layer.setPackedTerrainCells(0, 0, records, () => true, bricks);
  drain(layer, worker);
  assert.deepEqual(neighborFaces(), [5, 5, 6]);
  assert.equal(layer.getCollisionBoxesInAABB(bounds, true).length, 3);
  layer.clearChunk(0, 0);
  assert.equal(layer.getCollisionBoxesInAABB(bounds, true).length, 3);
  drain(layer, worker);
  assert.deepEqual(neighborFaces(), [6, 6, 6]);
  assert.equal(layer.getCollisionBoxesInAABB(bounds, true).length, 2);
});

test('the world prepares handoff materials only for published micro draws, including unbatching', () => {
  const world = new World(new THREE.Scene()), layer = world.microVoxels;
  const handoff = world.distantSurface.handoff;
  world.activeChunkKeys.add('0,0');
  handoff.enabled.value = true;
  for (const x of [1, 18, 35]) layer.set(x, 1, 1, 0x345678);
  layer.updateMesh();
  world.processInteractiveTerrainWork();
  assert.equal(layer.renderMeshes.size, 1);
  assert.equal(layer.meshChunks.size, 3);
  for (const mesh of layer.renderMeshes.values()) assert.ok(handoff.getPrefetchDraw(mesh));
  for (const mesh of layer.meshChunks.values()) assert.equal(handoff.getPrefetchDraw(mesh), undefined);
  layer.setRenderBatchingEnabled(false);
  world.processInteractiveTerrainWork();
  assert.equal(layer.renderMeshes.size, 3);
  for (const mesh of layer.renderMeshes.values()) assert.ok(handoff.getPrefetchDraw(mesh));
});

test('worker-indexed city and island details match direct installation, edits, meshes and collision', () => {
  for (const [version, chunkZ] of [[TERRAIN_GENERATOR_COPPER_METROPOLIS, 58], [TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, 59]]) {
    const packed = new TerrainGenerator(42, version).generateChunk(new Chunk(500, chunkZ, null));
    const { records, bricks } = indexTerrainDetails(packed)!;
    assert.ok(bricks.length > 3);
    const indexed = new MicroVoxelLayer(), reference = new MicroVoxelLayer();
    const mx = 131072 - 128, mz = 16384 - 128;
    const include = (x: number, y: number, z: number) => Chunk.getIndex(x >> 3, y >> 3, z >> 3) !== bricks[0];
    indexed.setPackedTerrainCells(mx, mz, records, include, bricks);
    reference.setPackedTerrainCells(mx, mz, packed, include);
    assert.deepEqual(new Map(indexed.cells), new Map(reference.cells));
    assert.deepEqual(new Map(indexed.materials), new Map(reference.materials));
    const i = bricks[1], x = mx + records[i], y = records[i + 1], z = mz + records[i + 2];
    for (const layer of [indexed, reference]) layer.set(x, y, z, 0xabcdef, null, 61);
    const worker = attachWorker(indexed);
    drain(indexed, worker);
    reference.updateMesh();
    assert.deepEqual(meshData(indexed), meshData(reference));
    assert.equal(indexed.getPublishedCollisionColor(x, y, z), 0xabcdef);
    indexed.clearChunk(1023, 127);
    drain(indexed, worker);
    assert.equal(indexed.cells.size, 0);
    assert.equal(indexed.getPublishedCollisionColor(x, y, z), null);
  }
});

test('indexed Skyweave detail matches editable cells and worker meshes at the wrapped world edge', () => {
  const chunk = new Chunk(512, 64, null);
  new TerrainGenerator(42, TERRAIN_GENERATOR_SKYWEAVE).generateChunk(chunk);
  const records = chunk.terrainDetails, bricks = chunk.terrainDetailBricks!;
  assert.ok(bricks.length && records.length > 4096);
  const indexed = new MicroVoxelLayer(), reference = new MicroVoxelLayer();
  const mx = 131072 - 128, mz = 16384 - 128;
  const suppressed = bricks[0];
  const include = (x: number, y: number, z: number) => Chunk.getIndex(x >> 3, y >> 3, z >> 3) !== suppressed;
  const count = indexed.setPackedTerrainCells(mx, mz, records, include, bricks);
  assert.equal(count, reference.setPackedTerrainCells(mx, mz, records, include));
  assert.equal(indexed.cells.size, count);
  assert.equal(indexed.materials.size, reference.materials.size);
  for (let i = 0; i < records.length; i += 4) {
    const x = mx + records[i], y = records[i + 1], z = mz + records[i + 2];
    assert.equal(indexed.get(x, y, z), reference.get(x, y, z));
    assert.equal(indexed.getMaterial(x, y, z), reference.getMaterial(x, y, z));
  }
  assert.deepEqual(new Map(indexed.cells), new Map(reference.cells));
  assert.deepEqual(new Map(indexed.materials), new Map(reference.materials));

  // Mix mutable edits, a generated partition, and a halo across the torus seam.
  const i = bricks[1], x = mx + records[i], y = records[i + 1], z = mz + records[i + 2];
  for (const layer of [indexed, reference]) {
    assert.ok(layer.set(x, y, z, 0xabcdef, 'road', 2));
    layer.set(0, y, z, 0x101010);
  }
  const worker = attachWorker(indexed);
  drain(indexed, worker);
  reference.updateMesh();
  assert.deepEqual(meshData(indexed), meshData(reference));
  assert.deepEqual(indexed.extractCellsInBox(x, y, z, x, y, z), reference.extractCellsInBox(x, y, z, x, y, z));
  assert.equal(indexed.get(x, y, z), null);
  assert.equal(indexed.getPublishedCollisionColor(x, y, z), 0xabcdef);
});

test('unloading and replacing generated bricks keeps collision on the last published geometry', () => {
  const layer = new MicroVoxelLayer();
  const brick = new Uint32Array([0, 8, 1]);
  const original = new Uint32Array([0, 0, 0, 0, 2, 0, 0, 0x97010203]);
  layer.setPackedTerrainCells(0, 0, original, () => true, brick);
  const worker = attachWorker(layer);
  drain(layer, worker);
  assert.equal(layer.clearChunk(0, 0), 2);
  const replacement = new Uint32Array([1, 0, 0, 0xabcdef, 3, 0, 0, 0x97010203]);
  layer.setPackedTerrainCells(0, 0, replacement, () => true, brick);
  assert.equal(layer.get(0, 0, 0), null);
  assert.equal(layer.get(1, 0, 0), 0xabcdef);
  assert.equal(layer.getPublishedCollisionColor(0, 0, 0), 0);
  assert.equal(layer.getPublishedCollisionColor(1, 0, 0), null);
  const bounds = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  const published = () => layer.getCollisionBoxesInAABB(bounds, true).map(b => b.minX).sort();
  assert.deepEqual(published(), [0, 0.25]);
  layer.delete(3, 0, 0);
  assert.equal(layer.getPublishedCollisionColor(2, 0, 0), 0x010203);
  drain(layer, worker);
  assert.deepEqual(published(), [0.125]);
  assert.equal(layer.getPublishedCollisionColor(1, 0, 0), 0xabcdef);
  assert.equal(layer.materials.size, 0);
});

test('micro background queue follows wrapped player distance while direct edits keep priority', () => {
  const layer = new MicroVoxelLayer();
  layer.set(800, 8, 800, 1);
  layer.set(131071, 8, 16383, 2);
  layer.set(161, 8, 1, 3);
  layer.setMeshFocus(0, 0);
  layer.updateMesh(1);
  assert.ok(layer.meshChunks.has('8191,1023,0'), 'the nearby wrapped seam precedes the old distant task');
  layer.prioritizeMeshAt(161, 1, 8);
  layer.setMeshFocus(2, 2);
  layer.updateMesh(1);
  assert.ok(layer.meshChunks.has('10,0,0'), 'movement must not displace a direct edit');
  assert.equal(layer.meshChunks.has('50,50,0'), false);
});

test('arrivals alone re-sort the micro queue at a bounded rate; focus changes re-sort at once', () => {
  const layer = new MicroVoxelLayer() as any;
  const realNow = performance.now;
  let now = 1000;
  (performance as any).now = () => now;
  try {
    layer.setMeshFocus(0, 0);
    layer.set(808, 8, 808, 1);            // far, inside partition 50,50
    layer.set(24, 8, 8, 2);               // near, inside partition 1,0
    layer.sortMeshQueue();
    const order = () => [...layer.dirtyMeshChunks];
    assert.deepEqual(order(), ['1,0,0', '50,50,0'], 'the first sort ranks by distance');

    now += MESH_QUEUE_RESORT_INTERVAL_MS / 2;
    layer.set(8, 8, 8, 3);                // nearest, arrives within the interval
    layer.sortMeshQueue();
    assert.deepEqual(order(), ['1,0,0', '50,50,0', '0,0,0'], 'an arrival does not force a full re-sort');

    now += MESH_QUEUE_RESORT_INTERVAL_MS;
    layer.sortMeshQueue();
    assert.deepEqual(order(), ['0,0,0', '1,0,0', '50,50,0'], 'the next interval restores distance order');

    layer.set(168, 8, 8, 4);
    layer.setMeshFocus(101, 101);          // focus jumps to the far partition (metres)
    layer.sortMeshQueue();
    assert.equal(order()[0], '50,50,0', 'a focus change re-sorts without waiting');

    layer.prioritizeMeshAt(8, 8, 8);
    layer.set(812, 8, 812, 5);
    now += MESH_QUEUE_RESORT_INTERVAL_MS;
    layer.sortMeshQueue();
    assert.equal(order()[0], '0,0,0', 'a direct edit stays first through later sorts');
  } finally {
    (performance as any).now = realNow;
  }
});

test('the default micro mesh pool scales with cores within fixed bounds', () => {
  assert.deepEqual([0, 1, 4, 7, 8, 10, 12, 64, Number.NaN].map(defaultMicroMeshWorkerCount),
    [1, 1, 1, 1, 2, 2, 2, 2, 1]);
});

test('a micro mesh pool balances snapshots and matches local meshing', () => {
  const build = (layer: MicroVoxelLayer) => {
    for (let i = 0; i < 40; i++) layer.set(i * 16 + 8, 1, 8, 0x336699 + i);
  };
  const local = new MicroVoxelLayer();
  build(local);
  local.updateMesh();

  const pooled = new MicroVoxelLayer() as any;
  build(pooled);
  const primary = attachWorker(pooled);
  const extra = new MicroWorker();
  pooled.attachMeshWorker(extra, true);
  pooled.meshWorkerLimit = 1;
  pooled.updateMesh();
  assert.deepEqual([primary.requests.length, extra.requests.length], [16, 0], 'a limit of one uses only the primary');
  pooled.meshWorkerLimit = 2;
  pooled.updateMesh();
  assert.deepEqual([primary.requests.length, extra.requests.length], [16, 16], 'the queue bound grows with the pool');
  assert.equal(new Set([...primary.requests, ...extra.requests].map(request => request.requestId)).size, 32);

  for (let turn = 0; turn < 1000 && pooled.dirty; turn++) {
    while (extra.requests.length) extra.complete(extra.requests.length - 1);
    while (primary.requests.length) primary.complete(0);
    pooled.updateMesh();
  }
  assert.equal(pooled.dirty, false);
  assert.deepEqual(meshData(pooled), meshData(local), 'results arriving from either worker publish identically');
});

test('a failing pool worker disables the whole pool without losing partitions', () => {
  const layer = new MicroVoxelLayer() as any;
  for (let i = 0; i < 20; i++) layer.set(i * 16 + 8, 1, 8, 0x445566);
  const primary = attachWorker(layer);
  const extra = new MicroWorker();
  layer.attachMeshWorker(extra, true);
  layer.meshWorkerLimit = 2;
  layer.updateMesh();
  assert.ok(extra.requests.length > 0);
  const warn = console.warn;
  console.warn = () => {};
  try {
    extra.onerror!({ message: 'boom' });
  } finally {
    console.warn = warn;
  }
  assert.equal(primary.terminated, true);
  assert.equal(extra.terminated, true);
  for (let turn = 0; turn < 100 && layer.dirty; turn++) layer.updateMesh();
  assert.equal(layer.dirty, false);
  assert.equal(layer.meshChunks.size, 20, 'every partition is rebuilt by local meshing');
});

test('empty-to-empty micro partitions do not consume the per-call build count', () => {
  const layer = new MicroVoxelLayer() as any;
  // Thirty partitions, nearer the focus than the real work, that are dirtied
  // and emptied before any mesh exists; the queue reaches them first.
  for (let i = 0; i < 30; i++) { layer.set(i * 16 + 8, 8, 8, 1); layer.delete(i * 16 + 8, 8, 8); }
  for (let i = 0; i < 3; i++) layer.set(i * 16 + 8, 8, 1608, 0x226644);
  layer.setMeshFocus(0, 0);
  layer.updateMesh(3);
  assert.equal(layer.meshChunks.size, 3, 'the counted builds are not crowded out by empty partitions');
  assert.equal(layer.dirty, false, 'the empty partitions were retired in the same call');

  // Removing an existing mesh still counts as publication work.
  const removal = new MicroVoxelLayer() as any;
  for (let i = 0; i < 4; i++) removal.set(i * 16 + 8, 8, 8, 0x226644);
  removal.updateMesh();
  assert.equal(removal.meshChunks.size, 4);
  for (let i = 0; i < 4; i++) removal.delete(i * 16 + 8, 8, 8);
  removal.updateMesh(2);
  assert.equal(removal.meshChunks.size, 2, 'two removals fill a limit of two');
  removal.updateMesh(2);
  assert.equal(removal.meshChunks.size, 0);
});

test('emptying a partition with an outstanding worker snapshot discards the stale result', () => {
  const layer = new MicroVoxelLayer() as any;
  layer.set(8, 8, 8, 0x226644);
  const worker = attachWorker(layer);
  layer.updateMesh();
  assert.equal(worker.requests.length, 1);
  layer.delete(8, 8, 8);
  assert.equal(layer.dirtyMeshChunks.has('0,0,0'), true, 'an in-flight build must be superseded');
  worker.complete();
  for (let turn = 0; turn < 10 && layer.dirty; turn++) layer.updateMesh();
  assert.equal(layer.meshChunks.size, 0, 'the stale snapshot never publishes');
  assert.equal(layer.getPublishedCollisionColor(8, 8, 8), null);
});

test('a forgotten partition that is filled again never reuses a stale revision', () => {
  const layer = new MicroVoxelLayer() as any;
  layer.set(8, 8, 8, 0x112233);
  const worker = attachWorker(layer);
  layer.updateMesh();
  assert.equal(worker.requests.length, 1);
  const firstRevision = layer.meshChunkRevisions.get('0,0,0');
  layer.delete(8, 8, 8);
  worker.complete();                       // stale result for the emptied partition
  for (let turn = 0; turn < 10 && layer.dirty; turn++) layer.updateMesh();
  assert.equal(layer.meshChunkRevisions.has('0,0,0'), false, 'the settled empty partition is forgotten');
  layer.set(9, 9, 9, 0x445566);            // same partition, new content
  const refilledRevision = layer.meshChunkRevisions.get('0,0,0');
  assert.ok(refilledRevision > firstRevision, 'revisions keep increasing after a partition is forgotten');
  drain(layer, worker);
  assert.equal(layer.meshChunks.size, 1);
  assert.equal(layer.getPublishedCollisionColor(9, 9, 9), 0x445566);
  assert.equal(layer.getPublishedCollisionColor(8, 8, 8), null);
});

test('micro worker lookahead is bounded and a direct edit bypasses a full background queue', () => {
  const layer = new MicroVoxelLayer();
  for (let i = 0; i < 40; i++) layer.set(i * 16 + 1, 1, 1, 1);
  const worker = attachWorker(layer);
  layer.updateMesh();
  assert.equal(worker.requests.length, 16);
  layer.updateMesh();
  assert.equal(worker.requests.length, 16, 'a stalled worker cannot grow the buffer queue');
  layer.set(39 * 16 + 1, 1, 1, 2);
  layer.prioritizeMeshAt(39 * 16 + 1, 1, 1);
  layer.updateMesh(1);
  assert.equal(layer.getPublishedCollisionColor(39 * 16 + 1, 1, 1), 2);
  assert.equal(worker.requests.length, 16);
  drain(layer, worker);
});

test('late micro worker results cannot overwrite a newer edit or collision publication', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 1, 1, 1); layer.updateMesh();
  const worker = attachWorker(layer);
  layer.set(1, 1, 1, 2); layer.updateMesh();
  assert.equal(worker.requests.length, 1);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 1);
  layer.set(1, 1, 1, 3); layer.prioritizeMeshAt(1, 1, 1); layer.updateMesh();
  const newest = layer.meshChunks.get('0,0,0');
  worker.complete(); layer.updateMesh();
  assert.equal(layer.meshChunks.get('0,0,0'), newest);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 3);
});

test('worker micro results respect AOI eviction, snapshot blocking and atomic publication', () => {
  const layer = new MicroVoxelLayer();
  const active = new Set(['0,0']), barrier = new Set(['0,0']);
  layer.set(1, 1, 1, 1); layer.updateMesh();
  const previous = layer.meshChunks.get('0,0,0');
  const worker = attachWorker(layer);
  layer.set(1, 1, 1, 2);
  layer.updateMesh(64, active, null, Infinity, barrier);
  assert.equal(layer.isDeferredPublicationReady('0,0', active), false);
  assert.deepEqual([...layer.getPendingStandardChunkKeys(active)], ['0,0']);
  worker.complete();
  layer.updateMesh(64, new Set(), null, Infinity, barrier);
  assert.equal(layer.meshChunks.get('0,0,0'), previous);
  layer.updateMesh(64, active, null, Infinity, barrier);
  worker.complete();
  layer.updateMesh(64, active, active, Infinity, barrier);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 1);
  layer.updateMesh(64, active, null, Infinity, barrier);
  worker.complete();
  layer.updateMesh(64, active, null, Infinity, barrier);
  assert.equal(layer.isDeferredPublicationReady('0,0', active), true);
  assert.equal(layer.meshChunks.get('0,0,0'), previous);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 1);
  layer.publishDeferredForStandardChunk('0,0', () => {});
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 2);
});

test('micro worker failure returns unfinished jobs to the budgeted local mesher', t => {
  t.mock.method(console, 'warn', () => {});
  const layer = new MicroVoxelLayer();
  layer.set(1, 1, 1, 7);
  const worker = attachWorker(layer);
  layer.updateMesh();
  worker.onerror!({ message: 'test worker failure' });
  assert.equal(worker.terminated, true);
  layer.updateMesh();
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 7);
  assert.equal(layer.dirty, false);
});

test('evicted empty micro partitions retire outside the AOI without loading authored detail', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 1, 1, 1); layer.set(20, 1, 1, 1); layer.updateMesh();
  layer.clearChunk(0, 0);
  layer.set(257, 1, 1, 2);
  layer.updateMesh(64, new Set(['1,0']));
  assert.equal(layer.meshChunks.size, 0);
  assert.equal(layer.renderMeshes.size, 0);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), null);
  assert.equal(layer.getPublishedCollisionColor(257, 1, 1), null);
  assert.equal(layer.get(257, 1, 1), 2);
  layer.updateMesh(64, new Set(['2,0']));
  assert.equal(layer.getPublishedCollisionColor(257, 1, 1), 2);
});

function emptyTerrainResult(world: any, job: any) {
  const chunk = new Chunk(job.cx, job.cz, null);
  return { ok: true, type: 'generate', requestId: job.requestId, cx: job.cx, cz: job.cz,
    blocks: chunk.blocks, terrainColors: chunk.colors, terrainMaterials: chunk.materials,
    terrainDetails: chunk.terrainDetails, mesh: world.mesher.buildChunkMeshData(chunk) };
}

test('terrain worker completion starts bounded lookahead without waiting for an idle callback', t => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3); world.updateChunksAround(0, 0, false);
  const requests: any[] = [];
  const worker: any = { postMessage: (request: import('../src/voxel/TerrainStreamProtocol.ts').TerrainWorkerRequest) => requests.push(request) };
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete (globalThis as any).window;
  });
  t.mock.method(globalThis, 'Worker', function () { return worker; } as any);
  world.initializeTerrainWorker();
  world.dispatchTerrainWorkerJob();
  for (let i = 0; i < 4; i++) {
    const job = world.terrainWorkerJob;
    worker.onmessage({ data: emptyTerrainResult(world, job) });
    assert.equal(requests.length, Math.min(i + 2, 4));
  }
  assert.equal(world.terrainWorkerJob, null);
  assert.equal(world.completedTerrainWorkerJobs.length, 4);
  assert.equal(new Set(requests.map(r => `${r.cx},${r.cz}`)).size, 4);
  // Rendering consumes a result and refills the worker even with no edits and
  // no browser idle time. Do not initialize a micro worker in this Node test.
  world.processInteractiveTerrainWork();
  assert.equal(world.chunks.size, 1);
  assert.equal(requests.length, 5);
});

test('one standard/micro barrier cannot block independent terrain results or generation', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3); world.updateChunksAround(0, 0, false);
  const requests: any[] = [];
  world.terrainWorker = { postMessage: (request: import('../src/voxel/TerrainStreamProtocol.ts').TerrainWorkerRequest) => requests.push(request) };
  const chunk = world.getOrCreateChunk(0, 0);
  world.microVoxels.set(1, 200, 1, 1);
  world.crossLayerPublicationChunks.add('0,0');
  const blocked = { job: { type: 'remesh', key: '0,0', cx: 0, cz: 0, dataVersion: chunk.dataVersion },
    result: { mesh: world.mesher.buildChunkMeshData(chunk) } };
  const job = { type: 'generate', key: '1,0', cx: 1, cz: 0 };
  world.completedTerrainWorkerJobs.push(blocked, { job, result: emptyTerrainResult(world, job) });
  assert.equal(world.dispatchTerrainWorkerJob(), true);
  assert.notEqual(`${requests[0].cx},${requests[0].cz}`, '0,0');
  assert.notEqual(`${requests[0].cx},${requests[0].cz}`, '1,0');
  assert.equal(world.publishCompletedTerrainWorkerJob(), true);
  assert.ok(world.getChunk(1,0)?.mesh);
  assert.ok(world.crossLayerPublicationChunks.has('0,0'));
  assert.ok(world.completedTerrainWorkerJobs.includes(blocked));
  assert.equal(world.microVoxels.getPublishedCollisionColor(1, 200, 1), null);
});
