import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  TERRAIN_GENERATOR_AETHER_ARCHIPELAGO, TERRAIN_GENERATOR_COPPER_METROPOLIS,
  TERRAIN_GENERATOR_SKYWEAVE, TerrainGenerator,
} from '../src/worldgen/TerrainGenerator.ts';
import { World } from '../src/voxel/World.ts';
import { Chunk } from '../src/voxel/Chunk.ts';
import type { GeneratedMicroPartition } from '../src/voxel/GeneratedMicroPartition.ts';
import { indexTerrainDetails } from '../src/voxel/TerrainDetailBricks.ts';
import { MicroVoxelLayer, MESH_QUEUE_RESORT_INTERVAL_MS, defaultMicroMeshWorkerCount } from '../src/voxel/MicroVoxelLayer.ts';
import { buildMicroMeshSnapshot, type MicroMeshRequest, type MicroMeshSnapshot } from '../src/voxel/MicroMeshSnapshot.ts';
import { MicroMeshCache } from '../src/voxel/MicroMeshCache.ts';
import { getTerrainKernels } from '../src/wasm/TerrainKernels.ts';

class MicroWorker {
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  requests: MicroMeshSnapshot[] = [];
  terminated = false;
  private table?: Float64Array;
  tablesSent = 0;
  postMessage(request: MicroMeshRequest, transfer: Transferable[]) {
    const cloned = structuredClone(request, { transfer });
    if (cloned.linear) { this.table = cloned.linear; this.tablesSent++; }
    assert.ok(this.table);
    this.requests.push({ ...cloned, linear: this.table });
  }
  terminate() { this.terminated = true; }
  complete(index = 0) {
    const request = this.requests.splice(index, 1)[0];
    const mesh = buildMicroMeshSnapshot(request);
    this.onmessage!({ data: structuredClone({ requestId: request.requestId, mesh }, {
      transfer: [mesh.positions.buffer],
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

test('packed mesh results transfer once and sparse requests clear the previous WASM halo', () => {
  const linear = Float64Array.from({ length: 256 }, (_, i) => i / 255);
  const cells = new Uint32Array([343, 0xaabbcd, 344, 0x111112, 342, 1]);
  const dense = new Uint32Array(18 * 18 * 3);
  for (let i = 0; i < cells.length; i += 2) dense[cells[i]] = cells[i + 1];
  const request = { cells, height: 1, minY: 7, requestId: 1, linear };
  const result = buildMicroMeshSnapshot(request);
  const arrays = [result.positions, result.normals, result.colors, result.indices];
  const packed = result.positions.buffer;
  assert.ok(packed.byteLength > 0 && arrays.every(view => view.buffer === packed));
  assert.equal(packed.byteLength, arrays.reduce((sum, view) => sum + view.byteLength, 0));
  const received = structuredClone(result, { transfer: [packed] });
  assert.ok(arrays.every(view => view.byteLength === 0));
  assert.deepEqual(received, getTerrainKernels()!.meshMicroPartition(dense, 1, 7, linear));
  const empty = buildMicroMeshSnapshot({ ...request, cells: new Uint32Array() });
  assert.equal(empty.indices.length, 0);
  assert.throws(() => buildMicroMeshSnapshot({ ...request, cells: new Uint32Array([343]) }), RangeError);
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

function installBricks(layer: MicroVoxelLayer, x: number, z: number, packed: number[]) {
  const { records, bricks } = indexTerrainDetails(new Uint32Array(packed))!;
  layer.setPackedTerrainCells(x, z, records, () => true, bricks);
}

test('streamed neighbors only remesh for aligned faces, including glass and wrapped seams', () => {
  for (const axis of [0, 2]) for (const sign of [-1, 1]) {
    const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
    const offset = sign < 0 ? (axis === 0 ? 131072 : 16384) - 128 : 128;
    const x = axis === 0 ? offset : 0, z = axis === 2 ? offset : 0;
    const cells = (side: number, incoming: boolean) => {
      const values: number[] = [];
      // Same edge with different lanes, different heights in the same brick,
      // solid behind glass, then three kinds of actual occlusion.
      for (let i = 0; i < 6; i++) {
        const lane = i * 16 + 9 + Number(incoming && i === 0);
        const y = 26 + Number(incoming && i === 1);
        const glass = incoming ? i === 2 || i === 4 : i === 4 || i === 5;
        values.push(axis === 0 ? side : lane, y, axis === 2 ? side : lane, (glass ? 0x3d000000 : 0) + i);
      }
      return values;
    };
    installBricks(layer, x, z, cells(sign < 0 ? 127 : 0, false));
    drain(layer, worker);
    // Workers can return in any order. Sort along the edge before comparing.
    const along = axis === 0 ? 'z' : 'x';
    const original = [...layer.meshChunks].sort((a, b) => a[1].position[along] - b[1].position[along]);
    const faces = () => original.map(([key]) => layer.meshChunks.get(key)!.geometry.index!.count / 6);
    installBricks(layer, 0, 0, cells(sign < 0 ? 0 : 127, true));
    drain(layer, worker);
    assert.deepEqual(faces(), [6, 6, 6, 5, 5, 5]);
    for (const [key, mesh] of original.slice(0, 3)) assert.equal(layer.meshChunks.get(key), mesh);
    layer.clearChunk(0, 0);
    drain(layer, worker);
    assert.deepEqual(faces(), [6, 6, 6, 6, 6, 6]);
    for (const [key, mesh] of original.slice(0, 3)) assert.equal(layer.meshChunks.get(key), mesh);
  }
});

test('unloading uses the last attached cells even across multiple changes before publication', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  installBricks(layer, 128, 0, [0, 0, 0, 2]);
  installBricks(layer, 0, 0, [127, 0, 1, 1]);
  drain(layer, worker);
  layer.clearChunk(0, 0);
  installBricks(layer, 0, 0, [127, 0, 0, 1]);
  layer.updateMesh();
  assert.ok(worker.requests.length);
  layer.clearChunk(0, 0);
  drain(layer, worker);
  assert.equal(layer.meshChunks.get('8,0,0')!.geometry.index!.count, 36);
  assert.equal(layer.getPublishedCollisionColor(127, 0, 1), null);
});

test('generated vertical neighbors respond only to aligned cells on the touching layers', () => {
  for (const y of [15, 16]) {
    const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
    installBricks(layer, 0, 0, [9, y, 9, 0x123, 25, y, 9, 0x456]);
    drain(layer, worker);
    const key = (x: number) => `${x},0,${y >> 4}`;
    const unchanged = layer.meshChunks.get(key(1));
    installBricks(layer, 0, 0, [9, 31 - y, 9, 0x333, 25, 31 - y, 8, 0x444]);
    drain(layer, worker);
    assert.equal(layer.meshChunks.get(key(0))!.geometry.index!.count, 30);
    assert.equal(layer.meshChunks.get(key(1)), unchanged);
  }
});

test('identical generated snapshots skip the worker but keep independent geometry and collision', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  const cells = [1, 3, 1, 0xabcdef];
  installBricks(layer, 0, 0, cells);
  drain(layer, worker);
  const original = layer.meshChunks.get('0,0,0')!;
  const positions = original.geometry.getAttribute('position').array.slice();
  const colors = original.geometry.getAttribute('color').array.slice();
  const indices = original.geometry.index!.array.slice();
  original.geometry.getAttribute('color').array.fill(0);
  original.geometry.index!.array.fill(0);
  installBricks(layer, 128, 0, cells);
  assert.equal(layer.getPublishedCollisionColor(129, 3, 1), null);
  assert.equal(layer.updateMesh(1), true);
  assert.equal(worker.requests.length, 0);
  const copy = layer.meshChunks.get('8,0,0')!;
  assert.notEqual(copy, original);
  assert.equal(copy.position.x, 16);
  assert.deepEqual(copy.geometry.getAttribute('position').array, positions);
  assert.deepEqual(copy.geometry.getAttribute('color').array, colors);
  assert.deepEqual(copy.geometry.index!.array, indices);
  assert.equal(layer.getPublishedCollisionColor(129, 3, 1), cells[3]);

  // A cached hit still belongs to its standard chunk's atomic publication.
  installBricks(layer, 256, 0, cells);
  layer.updateMesh(1, null, null, Infinity, new Set(['2,0']));
  assert.equal(worker.requests.length, 0);
  assert.equal(layer.meshChunks.has('16,0,0'), false);
  assert.equal(layer.getPublishedCollisionColor(257, 3, 1), null);
  assert.equal(layer.publishDeferredForStandardChunk('2,0', () => {}), 1);
  assert.equal(layer.getPublishedCollisionColor(257, 3, 1), cells[3]);

  installBricks(layer, 384, 0, [1, 4, 1, 0xabcdef]);
  installBricks(layer, 512, 0, [1, 3, 1, 0x123456]);
  layer.updateMesh();
  assert.equal(worker.requests.length, 2, 'height and color are part of the snapshot');
  drain(layer, worker);
});

test('micro cache compares the entire input even on a slot collision and skips oversized arrays', () => {
  const cache = new MicroMeshCache(), linear = new Float64Array(256);
  const cells = new Uint32Array([343, 1, 342, 0xabcd]);
  const first = cache.probe(cells, cells.length, 0, 1, linear)!;
  const mesh = buildMicroMeshSnapshot({ cells, height: 1, minY: 0, requestId: 1, linear });
  cache.remember(first, mesh);
  assert.equal(cache.probe(cells, cells.length, 0, 1, linear)?.mesh, mesh);
  assert.equal(cache.probe(cells, cells.length, 0, 1, linear.slice())?.mesh, undefined);
  let collision = false;
  for (let i = 1; i < 65536; i++) {
    if (i === 0xabcd) continue;
    cells[3] = i;
    const probe = cache.probe(cells, cells.length, 0, 1, linear)!;
    if (probe.slot !== first.slot) continue;
    collision = true;
    assert.equal(probe.mesh, undefined, 'a different boundary token must miss');
    break;
  }
  assert.equal(collision, true);
  assert.equal(cache.probe(new Uint32Array(514), 514, 0, 1, linear), undefined);
  const large = cache.probe(cells, cells.length, 0, 1, linear)!;
  cache.remember(large, { ...mesh, positions: new Uint16Array(2048) });
  assert.equal(cache.probe(cells, cells.length, 0, 1, linear)?.mesh, undefined);
});

test('overlapping worker replies share a cache slot without exceeding its byte or entry limit', () => {
  const cache = new MicroMeshCache(), linear = new Float64Array(256);
  const cells = new Uint32Array([343, 1, 342, 1]);
  const lookup = (input: Uint32Array) => cache.probe(input, input.length, 0, 1, linear)!;
  const entries = [lookup(cells)];
  for (let i = 2; i < 65536 && entries.length < 6; i++) {
    cells[3] = i;
    const probe = lookup(cells);
    if (probe.slot === entries[0].slot) entries.push(probe);
  }
  assert.equal(entries.length, 6);
  const mesh = buildMicroMeshSnapshot({ cells, height: 1, minY: 0, requestId: 1, linear });
  const duplicate = lookup(entries[2].cells);
  for (const entry of entries.slice(0, 4)) cache.remember(entry, mesh);
  cache.remember(duplicate, mesh);
  assert.equal(lookup(entries[0].cells), entries[0], 'a duplicate must not evict a unique result');
  cache.remember(entries[4], mesh);
  assert.equal(lookup(entries[1].cells).mesh, undefined, 'evict the least recently used result');
  assert.equal(lookup(entries[0].cells), entries[0]);
  cache.remember(entries[5], { ...mesh, positions: new Uint16Array(1900) });
  assert.ok(lookup(entries[5].cells).mesh);
  assert.equal(lookup(entries[0].cells).mesh, undefined, 'the byte cap also applies with fewer than four entries');
});

test('merged generated terrain materializes individual partitions only on demand', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  installBricks(layer, 0, 0, [1, 3, 1, 0xabcdef, 17, 3, 1, 0xff8800, 33, 5, 1, 0x224466]);
  drain(layer, worker);
  const parts = (layer as any).publishedParts;
  assert.equal(layer.meshChunkCount, 3);
  assert.equal(layer.renderMeshes.size, 1);
  assert.ok([...parts.values()].every(part => !part.mesh), 'no Three leaves for the merged source');
  const mesh = layer.getMeshChunk('1,0,0')!;
  assert.equal([...parts.values()].filter(part => part.mesh).length, 1);
  assert.equal(layer.getMeshChunk('1,0,0'), mesh);
  const inspected = layer.meshChunks;
  assert.equal(inspected.constructor, Map);
  assert.equal(inspected.get('1,0,0'), mesh);
  layer.setRenderBatchingEnabled(false);
  assert.equal(layer.renderMeshes.get('1,0,0'), mesh);
  assert.equal(layer.renderMeshes.size, 3);
  layer.setRenderBatchingEnabled(true);
  assert.equal(layer.renderMeshes.size, 1);
  layer.clearChunk(0, 0);
  drain(layer, worker);
  assert.equal(layer.meshChunks, inspected);
  assert.equal(inspected.size, 0);
  installBricks(layer, 128, 0, [1, 3, 1, 0x123456]);
  drain(layer, worker);
  assert.equal(inspected.get('8,0,0'), layer.getMeshChunk('8,0,0'));
  layer.clearChunk(1, 0);
  drain(layer, worker);
  assert.equal(layer.renderMeshes.size, 0);
});

test('post-fade retirement clears the complete batch and only queues occluded neighbors', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  installBricks(layer, 0, 0, [0, 5, 0, 1, 127, 5, 0, 1, 127, 5, 26, 1]);
  installBricks(layer, 128, 0, [0, 5, 0, 2, 0, 5, 27, 2]);
  installBricks(layer, 131072 - 128, 0, [127, 5, 0, 3]);
  drain(layer, worker);
  const unaffected = layer.meshChunks.get('8,1,0')!;
  let disposed = 0;
  layer.renderMeshes.get('0,0')!.geometry.addEventListener('dispose', () => disposed++);
  assert.equal(layer.getPublishedCollisionColor(0, 5, 0), 1);
  assert.equal(layer.meshChunks.get('8,0,0')!.geometry.index!.count, 30);
  assert.equal(layer.retireGeneratedChunk(0, 0), true);
  assert.equal(disposed, 1);
  assert.equal(layer.renderMeshes.has('0,0'), false);
  assert.equal(layer.meshChunks.size, 3);
  assert.equal(layer.getPublishedCollisionColor(0, 5, 0), null);
  assert.equal(layer.get(127, 5, 0), null);
  assert.equal((layer as any).standardChunkPartitions.has('0,0'), false);
  assert.deepEqual((layer as any).dirtyMeshChunks, new Set(['8,0,0', '8191,0,0']));
  drain(layer, worker);
  assert.equal(layer.meshChunks.get('8,0,0')!.geometry.index!.count, 36);
  assert.equal(layer.meshChunks.get('8191,0,0')!.geometry.index!.count, 36);
  assert.equal(layer.meshChunks.get('8,1,0'), unaffected);
  // Immediately reverse and re-enter through the same face.
  installBricks(layer, 0, 0, [0, 5, 0, 1, 127, 5, 0, 1]);
  drain(layer, worker);
  assert.equal(layer.meshChunks.get('8,0,0')!.geometry.index!.count, 30);
  assert.equal(layer.getPublishedCollisionColor(0, 5, 0), 1);
});

test('retirement falls back without mutating active jobs, authored edits or dense chunks', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  installBricks(layer, 0, 0, [1, 1, 1, 1, 17, 1, 1, 2]);
  layer.updateMesh();
  assert.equal(layer.retireGeneratedChunk(0, 0), false);
  drain(layer, worker);
  layer.set(17, 1, 1, 3);
  assert.equal(layer.retireGeneratedChunk(0, 0), false);
  assert.equal(layer.get(1, 1, 1), 1);
  assert.equal(layer.get(17, 1, 1), 3);
  assert.equal(layer.getPublishedCollisionColor(17, 1, 1), 2);
  drain(layer, worker);
  const dense: number[] = [];
  for (let i = 0; i < 129; i++) dense.push((i % 8) * 16, Math.floor(i / 8) * 16, 1, 3);
  installBricks(layer, 128, 0, dense);
  assert.equal(layer.retireGeneratedChunk(1, 0), false);
  assert.equal(layer.get(128, 0, 1), 3);
});

test('transferred chunk arrays are adopted intact and recycled generation starts clean', () => {
  const source = new Chunk(1, 2, null);
  source.setLocalBlock(15, 255, 1, 1, 0x123456, 61);
  const chunk = new Chunk(1, 2, null, source);
  assert.equal(chunk.blocks, source.blocks);
  assert.equal(chunk.colors, source.colors);
  assert.equal(chunk.materials, source.materials);
  assert.equal(chunk.colors[Chunk.getIndex(15, 255, 1)], 0x123456);
  assert.throws(() => new Chunk(0, 0, null, {
    blocks: new Uint8Array(0), colors: source.colors, materials: source.materials,
  }), RangeError);
  chunk.resetForTerrainGeneration();
  const empty = new Chunk(1, 2, null);
  assert.deepEqual(chunk.blocks, empty.blocks);
  assert.deepEqual(chunk.colors, empty.colors);
  assert.deepEqual(chunk.materials, empty.materials);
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

test('shared range pages preserve brick boundaries, including touching partitions on different pages', () => {
  const cells: number[] = [];
  for (let y = 0; y < 66; y++) for (const x of [0, 16, 32]) {
    cells.push(x, y * 16, 0, 0x100 + y, x, y * 16 + 15, 0, 0x200 + y);
  }
  const { records, bricks } = indexTerrainDetails(new Uint32Array(cells))!;
  const include = (x: number) => x < 32;
  const layer = new MicroVoxelLayer(), reference = new MicroVoxelLayer();
  assert.equal(layer.setPackedTerrainCells(0, 0, records, include, bricks), 264);
  reference.setPackedTerrainCells(0, 0, records, include);
  assert.deepEqual(new Map(layer.cells), new Map(reference.cells));
  const parts = (layer as any).chunkCells as Map<string, GeneratedMicroPartition>;
  assert.equal(parts.size, 132);
  assert.equal(new Set([...parts.values()].map(p => p.ranges)).size, 3);
  for (const p of parts.values()) {
    assert.equal([...p.brickRuns()].length, 2);
    assert.equal([...p.offsets()].length, 2);
    assert.ok(p.ranges.byteLength <= 4096);
  }
  for (const y of [32, 64]) {
    const below = parts.get(`1,0,${y - 1}`)!, above = parts.get(`1,0,${y}`)!;
    assert.notEqual(below.ranges, above.ranges);
    assert.ok(below.occludesNeighbor(above, 0, 1, 0));
    assert.ok(above.occludesNeighbor(below, 0, -1, 0));
    assert.equal(above.occludesNeighbor(parts.get(`0,0,${y}`)!, -1, 0, 0), false);
  }
  const worker = attachWorker(layer);
  drain(layer, worker);
  reference.updateMesh();
  assert.deepEqual(meshData(layer), meshData(reference));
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
  assert.deepEqual([primary.tablesSent, extra.tablesSent], [1, 1]);
  assert.deepEqual(meshData(pooled), meshData(local), 'results arriving from either worker publish identically');
});

test('a color mode change invalidates in-flight mesh colors and refreshes the worker table', () => {
  const layer = new MicroVoxelLayer(), worker = attachWorker(layer);
  const enabled = THREE.ColorManagement.enabled;
  try {
    layer.set(8, 1, 8, 0x336699);
    layer.updateMesh();
    assert.equal(worker.tablesSent, 1);
    THREE.ColorManagement.enabled = !enabled;
    worker.complete();
    layer.updateMesh();
    assert.equal(layer.meshChunks.size, 0);
    assert.equal(worker.tablesSent, 2);
    drain(layer, worker);
    const local = new MicroVoxelLayer();
    local.set(8, 1, 8, 0x336699);
    local.updateMesh();
    assert.deepEqual(meshData(layer), meshData(local));
  } finally {
    THREE.ColorManagement.enabled = enabled;
  }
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

test('cached detail resumes by wrapped distance, preserves ties and refocuses a partially restored window', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(4);
  const restored: string[] = [];
  world.ensureProceduralMicroChunk = (chunk: Chunk) => {
    const key = World.getChunkKey(chunk.cx, chunk.cz);
    restored.push(key);
    world.proceduralMicroChunks.add(key);
  };
  for (const [x, z] of [[1020, 0], [1022, 0], [0, 126], [3, 0]]) {
    world.chunks.set(World.getChunkKey(x, z), new Chunk(x, z, world));
  }
  const step = () => world.processPendingProceduralMicroChunks(performance.now(), 0);
  world.updateChunksAround(0, 0, false);
  step();
  // Both wrapped neighbors are two chunks away. Keep insertion order.
  assert.deepEqual(restored, ['1022,0']);
  world.updateChunksAround(16, 16, false);
  step();
  assert.deepEqual(restored, ['1022,0', '3,0']);
  step();
  step();
  assert.deepEqual(restored, ['1022,0', '3,0', '0,126']);
  assert.equal(world.pendingProceduralMicroChunks.size, 0, 'discard departed keys without restoring their detail');
});

test('only a timed-out idle slice with cached details waiting requests a shorter retry', t => {
  const world = new World(new THREE.Scene()) as any;
  world.lastStreamCenterKey = '0,0';
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'requestIdleCallback');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'requestIdleCallback', previous);
    else Reflect.deleteProperty(globalThis, 'requestIdleCallback');
  });
  const waits: number[] = [], budgets: number[] = [];
  let callback: IdleRequestCallback;
  Object.defineProperty(globalThis, 'requestIdleCallback', { configurable: true,
    value(fn: IdleRequestCallback, options: IdleRequestOptions) {
      callback = fn;
      waits.push(options.timeout!);
      return waits.length;
    },
  });
  world.updateChunksAround = (_x: number, _z: number, _work: boolean, ms: number) => budgets.push(ms);
  const run = (didTimeout: boolean) => {
    world.scheduleStreamingWork();
    world.scheduleStreamingWork();
    callback({ didTimeout, timeRemaining: () => didTimeout ? 0 : 6 });
  };
  run(true);
  run(true);
  world.pendingProceduralMicroChunks.set('2,0', new Chunk(2, 0, world));
  run(false);
  run(true);
  world.pendingProceduralMicroChunks.clear();
  run(true);
  assert.deepEqual(waits, [50, 50, 24, 50, 50]);
  assert.deepEqual(budgets, [1, 1, 3, 1, 1]);
});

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

test('only discarded worker meshes return to the generator and the pool remains bounded', () => {
  const world = new World(new THREE.Scene()) as any;
  const chunk = new Chunk(0, 0, null);
  for (let y = 0; y < 20; y += 2) for (let z = 0; z < 16; z += 2) {
    for (let x = 0; x < 16; x += 2) chunk.setLocalBlock(x, y, z, 1, 0x123456);
  }
  const worker = {
    postMessage(data: unknown, transfer: ArrayBuffer[]) {
      assert.ok(transfer.length);
      structuredClone(data, { transfer });
    },
  };
  world.terrainWorker = worker;
  let live: ArrayBuffer | undefined;
  for (let i = 0; i < 28; i++) {
    const data = world.mesher.buildStreamedChunkMeshData(chunk);
    world.publishChunkMesh(chunk, data);
    live = data.positions.buffer;
    assert.ok(live!.byteLength > 256 * 1024);
    assert.ok(world.retiredMeshBytes <= 8 * 1024 * 1024);
    assert.equal(world.retiredMeshBuffers.includes(live), false);
  }
  assert.ok(world.retiredMeshBuffers.length > 0 && world.retiredMeshBuffers.length < 27);
  const prefix = new Uint32Array(4096).fill(0x123456);
  const retired = new Chunk(0, 0, null, {
    blocks: new Uint8Array(chunk.blocks.length), colors: prefix, materials: new Uint8Array(1), compactChannels: true,
  });
  world.postGeneration(worker, {}, retired);
  assert.equal(prefix.byteLength, 0);
  assert.equal(retired.blocks.byteLength, 0);
  while (world.retiredMeshBuffers.length) world.postGeneration(worker, {}, null);
  assert.equal(world.retiredMeshBytes, 0);
  assert.ok(live!.byteLength > 0);
  // A local mesh has independent attributes which may have other owners.
  world.publishChunkMesh(chunk, world.mesher.buildChunkMeshData(chunk));
  world.postGeneration(worker, {}, null);
  assert.equal(live!.byteLength, 0);
  world.disposeChunkMesh(chunk);
  assert.equal(world.retiredMeshBytes, 0);
});

test('recycling a chunk never detaches another owner of a partial channel', () => {
  const world = new World(new THREE.Scene()) as any;
  const chunk = new Chunk(0, 0, null);
  const colors = new Uint32Array(chunk.colors.length + 1);
  const materials = new Uint8Array(chunk.materials.length + 1);
  chunk.colors = colors.subarray(0, -1);
  chunk.materials = materials.subarray(1);
  const worker = { postMessage: (data: unknown, transfer: ArrayBuffer[]) => structuredClone(data, { transfer }) };
  world.postGeneration(worker, {}, chunk);
  assert.equal(chunk.blocks.byteLength, 0);
  assert.ok(colors.byteLength && materials.byteLength);
});
