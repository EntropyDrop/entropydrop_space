import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { MicroVoxelLayer } from '../src/voxel/MicroVoxelLayer.ts';
import { MAX_MICRO_BATCH_VERTICES } from '../src/render/MicroRenderBatches.ts';
import { World, terrainRenderDistanceZ } from '../src/voxel/World.ts';
import { Chunk } from '../src/voxel/Chunk.ts';
import { VoxelMaterialIds } from '../src/voxel/VoxelMaterials.ts';
import { TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';

/** Published draw meshes, whether in the layer group or its command bundle. */
function drawMeshCount(layer: MicroVoxelLayer) {
  let count = 0;
  layer.group.traverse(object => { if ((object as THREE.Mesh).isMesh) count++; });
  return count;
}

function triangles(meshes: Iterable<THREE.Mesh>) {
  const result: string[] = [];
  for (const mesh of meshes) {
    const geometry = mesh.geometry, indices = geometry.index!.array;
    const p = geometry.getAttribute('position').array;
    const normal = geometry.getAttribute('normal'), color = geometry.getAttribute('color');
    const n = normal.array, c = color.array;
    for (const group of geometry.groups) {
      for (let i = group.start; i < group.start + group.count; i += 3) {
        const values = [group.materialIndex];
        for (let corner = 0; corner < 3; corner++) {
          const v = indices[i + corner], j = v * 3, ni = v * normal.itemSize, ci = v * color.itemSize;
          values.push(p[j] * mesh.scale.x + mesh.position.x,
            p[j + 1] * mesh.scale.y + mesh.position.y, p[j + 2] * mesh.scale.z + mesh.position.z,
            n[ni], n[ni + 1], n[ni + 2], c[ci], c[ci + 1], c[ci + 2]);
        }
        result.push(JSON.stringify(values));
      }
    }
  }
  return result.sort();
}

test('render batches preserve every published triangle, color, normal and material across seams', () => {
  const layer = new MicroVoxelLayer();
  for (const x of [0, 15, 16, 63, 127, 128, 131071]) {
    for (const z of [0, 15, 16, 127, 128, 16383]) {
      for (const y of [7, 17, 2000]) layer.set(x, y, z, 0x79b4de, null, y % 2);
    }
  }
  layer.updateMesh();
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
  assert.ok(layer.renderMeshes.size < layer.meshChunks.size / 2);
  assert.equal(drawMeshCount(layer), layer.renderMeshes.size);
  for (const mesh of layer.renderMeshes.values()) assert.ok(mesh.geometry.groups.length <= 2);
});

test('batch publication keeps deferred conversion geometry and collision atomic', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 1, 1, 0x123456); layer.set(20, 1, 1, 0x654321);
  layer.updateMesh();
  const batch = layer.renderMeshes.get('0,0')!;
  let disposed = 0;
  batch.geometry.addEventListener('dispose', () => disposed++);
  layer.delete(1, 1, 1);
  layer.updateMesh(Infinity, new Set(['0,0']), null, Infinity, new Set(['0,0']));
  assert.equal(layer.renderMeshes.get('0,0'), batch);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), 0x123456);
  layer.publishDeferredForStandardChunk('0,0', () => {});
  assert.equal(disposed, 1);
  assert.equal(layer.getPublishedCollisionColor(1, 1, 1), null);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
});

test('local edits replace only their chunk batch and fully empty batches are removed', () => {
  const layer = new MicroVoxelLayer();
  for (const x of [1, 20, 129, 148]) layer.set(x, 1, 1, 0xabcdef);
  layer.updateMesh();
  const far = layer.renderMeshes.get('1,0');
  layer.delete(1, 1, 1); layer.delete(20, 1, 1);
  layer.updateMesh();
  assert.equal(layer.renderMeshes.get('1,0'), far);
  assert.equal(layer.renderMeshes.size, 1);
  assert.equal(drawMeshCount(layer), 1);
});

test('dense authored geometry falls back to bounded partitions and can return to batching', () => {
  const layer = new MicroVoxelLayer();
  for (let x = 0; x < 16; x++) for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) {
    if ((x + y + z) % 2 === 0) layer.set(x, y, z, 0xabcdef);
  }
  layer.set(20, 1, 1, 0x123456);
  layer.updateMesh();
  assert.equal(layer.renderMeshes.size, 2);
  for (const [key, mesh] of layer.renderMeshes) assert.equal(mesh, layer.meshChunks.get(key));
  layer.clearChunk(0, 0); layer.updateMesh();
  assert.equal(layer.renderMeshes.size, 0);
  layer.set(1, 1, 1, 0xffffff); layer.set(20, 1, 1, 0xffffff); layer.updateMesh();
  assert.equal(layer.renderMeshes.size, 1);
  layer.setRenderBatchingEnabled(false);
  assert.equal(layer.renderMeshes.size, 2);
  layer.setRenderBatchingEnabled(true);
  assert.equal(layer.renderMeshes.size, 1);
});

test('dense chunks split into bounded batches and an edit rebuilds only its own batch', () => {
  const layer = new MicroVoxelLayer();
  // 40 sparse 2 m partitions in one standard chunk: too dense for one bounded
  // batch, far too many separate partition draws.
  for (let px = 0; px < 8; px++) for (let pz = 0; pz < 5; pz++) {
    for (let x = 0; x < 16; x += 4) for (let y = 0; y < 16; y += 4) for (let z = 0; z < 16; z += 4) {
      layer.set(px * 16 + x, y, pz * 16 + z, 0x3355aa + px * 16 + pz);
    }
  }
  layer.updateMesh();
  assert.equal(layer.meshChunks.size, 40);
  const vertices = [...layer.meshChunks.values()].reduce((sum, mesh) => sum + mesh.geometry.getAttribute('position').count, 0);
  assert.ok(vertices > MAX_MICRO_BATCH_VERTICES);
  assert.equal(layer.renderMeshes.size, Math.ceil(vertices / MAX_MICRO_BATCH_VERTICES));
  for (const mesh of layer.renderMeshes.values()) {
    assert.equal(mesh.userData.microRenderBatch, true);
    assert.ok(mesh.geometry.getAttribute('position').count <= MAX_MICRO_BATCH_VERTICES);
  }
  assert.equal(drawMeshCount(layer), layer.renderMeshes.size);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
  const before = new Set(layer.renderMeshes.values());
  layer.delete(4, 4, 4);
  layer.updateMesh();
  const after = [...layer.renderMeshes.values()];
  assert.equal(after.filter(mesh => before.has(mesh)).length, after.length - 1, 'only the edited batch is replaced');
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
  layer.setRenderBatchingEnabled(false);
  assert.equal(layer.renderMeshes.size, 40);
  assert.equal(drawMeshCount(layer), 40);
  layer.setRenderBatchingEnabled(true);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
  assert.equal(drawMeshCount(layer), layer.renderMeshes.size);
});

test('very dense chunks batch locally while keeping glass at its partition sort location', () => {
  const layer = new MicroVoxelLayer();
  for (const py of [0, 4]) for (let px = 0; px < 8; px++) for (let pz = 0; pz < 6; pz++) {
    for (let x = 0; x < 16; x += 4) for (let y = 0; y < 16; y += 4) for (let z = 0; z < 16; z += 4) {
      layer.set(px * 16 + x, py * 16 + y, pz * 16 + z, 0x3355aa);
    }
  }
  layer.set(2, 2, 2, 0xabcdee, null, VoxelMaterialIds.TRANSLUCENT);
  layer.set(5, 5, 5, 0xff1122, null, VoxelMaterialIds.EMISSIVE);
  layer.updateMesh();
  const sourceVertices = [...layer.meshChunks.values()].reduce((sum, mesh) => sum + mesh.geometry.getAttribute('position').count, 0);
  assert.ok(sourceVertices > 131_072, 'exercise the old chunk-wide fallback');
  assert.ok(layer.renderMeshes.size < layer.meshChunks.size / 4);
  assert.equal(drawMeshCount(layer), layer.renderMeshes.size);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));

  const glass = layer.renderMeshes.get('0,0,0')!;
  const source = layer.meshChunks.get('0,0,0')!;
  assert.deepEqual(glass.geometry.groups.map(group => group.materialIndex), [2]);
  assert.deepEqual(glass.position, source.position);
  assert.deepEqual(glass.geometry.boundingSphere, source.geometry.boundingSphere);
  assert.equal(glass.parent, layer.group);
  const batches = [...layer.renderMeshes.values()].filter(mesh => mesh !== glass);
  for (const mesh of batches) {
    assert.ok(mesh.geometry.getAttribute('position').count <= MAX_MICRO_BATCH_VERTICES);
    assert.ok(mesh.userData.bentSpan <= 8);
    assert.ok(mesh.userData.occupiedMaxY - mesh.userData.occupiedMinY <= 8);
    assert.equal(mesh.userData.standardChunkKey, '0,0');
    assert.equal(mesh.parent?.userData.spaceOpaqueTerrain, true);
  }

  const before = new Set(batches);
  layer.delete(4, 4, 4);
  layer.updateMesh();
  assert.equal([...layer.renderMeshes.values()].filter(mesh => before.has(mesh)).length, before.size - 1);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));

  layer.setRenderBatchingEnabled(false);
  assert.equal(layer.renderMeshes.get('0,0,0'), layer.meshChunks.get('0,0,0'));
  layer.setRenderBatchingEnabled(true);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
  layer.clearChunk(0, 0);
  layer.updateMesh();
  assert.equal(layer.renderMeshes.size, 0);
  assert.equal(drawMeshCount(layer), 0);
});

test('real Copper detail uses one draw mesh per standard chunk without removing triangles', () => {
  const layer = new MicroVoxelLayer(), chunk = new Chunk(512, 64, null);
  new TerrainGenerator(20260922, 2).generateChunk(chunk);
  layer.setPackedTerrainCells(512 * 128, 64 * 128, chunk.terrainDetails, () => true);
  layer.updateMesh();
  assert.ok(layer.meshChunks.size >= 50);
  assert.equal(layer.renderMeshes.size, 1);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
});

test('rectangular detail window preserves wrapped Z/X neighbors with a six-chunk Z cap', () => {
  const world = new World(new THREE.Scene());
  world.updateChunksAround(0, 0, false);
  assert.equal(world.activeChunkKeys.size, 17 * 9);
  for (const key of ['0,0', '0,127', '1023,0', '1023,127', '8,4', '1016,124']) {
    assert.ok(world.activeChunkKeys.has(key), key);
  }
  assert.equal(world.activeChunkKeys.has('0,5'), false);
  assert.equal(world.activeChunkKeys.has('0,123'), false);
  assert.equal(terrainRenderDistanceZ(3), 3);
  assert.equal(terrainRenderDistanceZ(24), 6);
  world.setRenderDistance(24); world.updateChunksAround(0, 0, false);
  assert.equal(world.renderDistance, 16);
  assert.equal(world.activeChunkKeys.size, 33 * 13);
  world.setRenderDistance(8, 8); world.updateChunksAround(0, 0, false);
  assert.equal(world.activeChunkKeys.size, 17 * 17, 'development comparison can restore the square window');
});

test('near AOI never publishes unsynchronized edge chunks, including torus seams', () => {
  const world = new World(new THREE.Scene());
  world.setRenderDistance(1000);
  world.setTerrainDataWindow({ centerChunkX: 1020, centerChunkZ: 124, radiusChunks: 16, radiusChunksZ: 12 });
  world.updateChunksAround(1, 1, false);
  assert.equal(world.renderDistance, 16);
  assert.ok(world.activeChunkKeys.has('12,0'));
  assert.equal(world.activeChunkKeys.has('13,0'), false);
  assert.ok(world.activeChunkKeys.has('1008,127'));
  world.setTerrainDataWindow({ centerChunkX: 4, centerChunkZ: 4, radiusChunks: 16, radiusChunksZ: 12 });
  world.updateChunksAround(1, 1, false);
  assert.ok(world.activeChunkKeys.has('13,0'), 'newly synchronized fringe becomes eligible');
  assert.equal(world.activeChunkKeys.has('1008,127'), false);
  world.setTerrainDataWindow(null);
  world.updateChunksAround(1, 1, false);
  assert.equal(world.activeChunkKeys.size, 33 * 13);
});

test('neighboring opaque micro draw meshes share a command bundle that re-records only on change', () => {
  const layer = new MicroVoxelLayer();
  for (const x of [1, 20, 129, 148]) layer.set(x, 1, 1, 0xabcdef);
  layer.updateMesh();
  const region = layer.group.children.find(child => (child as { isBundleGroup?: boolean }).isBundleGroup) as THREE.Group & { version: number };
  assert.ok(region, 'opaque meshes are grouped for command reuse');
  assert.equal(region.userData.spaceOpaqueTerrain, true);
  for (const mesh of layer.renderMeshes.values()) assert.equal(mesh.parent, region);
  layer.syncRenderCommands();
  const version = region.version;
  layer.syncRenderCommands();
  assert.equal(region.version, version, 'an unchanged frame replays the recorded commands');
  const mesh = layer.renderMeshes.values().next().value!;
  mesh.visible = false; layer.syncRenderCommands();
  assert.ok(region.version > version, 'culling changes re-record');
  const culled = region.version;
  mesh.castShadow = !mesh.castShadow; layer.syncRenderCommands();
  assert.ok(region.version > culled, 'shadow caster changes re-record');
  layer.setRenderCommandCachingEnabled(false);
  for (const draw of layer.renderMeshes.values()) assert.equal(draw.parent, layer.group);
  layer.setRenderCommandCachingEnabled(true);
  layer.delete(129, 1, 1); layer.delete(148, 1, 1); layer.updateMesh();
  assert.equal(drawMeshCount(layer), layer.renderMeshes.size, 'retired batches leave the bundle');
});

test('stable edits update only their vertex slots and retain pending writes until upload', () => {
  const layer = new MicroVoxelLayer();
  for (const x of [1, 20, 36]) layer.set(x, 1, 1, 0xabcdef);
  layer.updateMesh();
  const mesh = layer.renderMeshes.get('0,0')!;
  const color = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
  const index = mesh.geometry.index;
  const firstSlot = color.array.slice(0, 24 * 4);
  const region = mesh.parent as THREE.Group & { version: number };
  const version = region.version;
  for (const rgb of [0xbbccdd, 0x998877]) {
    layer.set(20, 1, 1, rgb);
    layer.updateMesh();
    assert.equal(layer.renderMeshes.get('0,0'), mesh);
    assert.deepEqual(color.updateRanges, [{ start: 24 * 4, count: 24 * 4 }]);
    assert.deepEqual(triangles([mesh]), triangles(layer.meshChunks.values()));
  }
  assert.ok(region.version > version, 'the renderer will upload dirty attributes');
  layer.delete(36, 1, 1); layer.set(37, 1, 1, 0xaabbcc);
  layer.updateMesh();
  assert.equal(layer.renderMeshes.get('0,0'), mesh);
  assert.equal(mesh.geometry.index, index);
  assert.deepEqual(color.array.slice(0, 24 * 4), firstSlot);
  assert.equal(color.updateRanges.length, 2);
  assert.deepEqual(triangles([mesh]), triangles(layer.meshChunks.values()));
  layer.set(20, 1, 1, 0x998877, null, VoxelMaterialIds.EMISSIVE);
  layer.updateMesh();
  assert.notEqual(layer.renderMeshes.get('0,0'), mesh, 'material regrouping rebuilds indices');
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
});

test('dense multi-partition glass batches locally with 3D center sorting and safe split disposal', () => {
  const layer = new MicroVoxelLayer();
  for (const py of [0, 4]) for (let px = 0; px < 8; px++) for (let pz = 0; pz < 6; pz++) {
    for (let x = 0; x < 16; x += 4) for (let y = 0; y < 16; y += 4) for (let z = 0; z < 16; z += 4) {
      layer.set(px * 16 + x, py * 16 + y, pz * 16 + z, 0x3355aa);
    }
  }
  for (let px = 0; px < 4; px++) for (let py = 0; py < 4; py++) {
    layer.set(px * 16 + 2, py * 16 + 2, 2, 0x88ccff, null, VoxelMaterialIds.TRANSLUCENT);
  }
  layer.updateMesh();
  const glassMeshes = [...layer.renderMeshes.values()].filter(mesh =>
    mesh.geometry.groups.some(group => group.materialIndex === 2));
  assert.equal(glassMeshes.length, 1, 'all 16 glass partitions in one 8m region merge into one glass batch');
  assert.equal(glassMeshes[0].parent, layer.group, 'glass batches stay in the transparent pass');
  assert.ok(glassMeshes[0].position.y > 0, 'merged glass uses its 3D cluster center for depth sorting');
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));

  // Toggling batching off and back on must not reuse disposed split geometries.
  const firstGlass = glassMeshes[0];
  let disposed = 0;
  firstGlass.geometry.addEventListener('dispose', () => disposed++);
  layer.setRenderBatchingEnabled(false);
  assert.equal(disposed, 1);
  layer.setRenderBatchingEnabled(true);
  const rebuiltGlass = [...layer.renderMeshes.values()].filter(mesh =>
    mesh.geometry.groups.some(group => group.materialIndex === 2));
  assert.equal(rebuiltGlass.length, 1);
  assert.notEqual(rebuiltGlass[0].geometry, firstGlass.geometry);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
});

test('sparse chunks separate glass so opaque micro geometry stays in the command bundle', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 1, 1, 0x336699);
  layer.set(20, 1, 1, 0x336699);
  layer.set(2, 2, 2, 0x88ccff, null, VoxelMaterialIds.TRANSLUCENT);
  layer.updateMesh();
  const opaque = [...layer.renderMeshes.values()].filter(mesh =>
    mesh.geometry.groups.every(group => group.materialIndex !== 2));
  const glass = [...layer.renderMeshes.values()].filter(mesh =>
    mesh.geometry.groups.some(group => group.materialIndex === 2));
  assert.equal(opaque.length, 1);
  assert.equal(glass.length, 1);
  assert.equal(opaque[0].parent?.userData.spaceOpaqueTerrain, true);
  assert.equal(glass[0].parent, layer.group);
  assert.deepEqual(triangles(layer.renderMeshes.values()), triangles(layer.meshChunks.values()));
});
