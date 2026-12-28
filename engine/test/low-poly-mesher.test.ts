import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LowPolyMesher } from '../src/mesher/LowPolyMesher.ts';
import { BlockTypes } from '../src/voxel/BlockTypes.ts';
import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from '../src/voxel/Chunk.ts';

function meshGeometry(chunk: Chunk): THREE.BufferGeometry {
  const group = new LowPolyMesher().buildChunkMesh(chunk);
  const mesh = group.children.find(child => (child as THREE.Mesh).isMesh) as THREE.Mesh | undefined;
  assert.ok(mesh, 'a non-empty chunk should create a mesh');
  return mesh.geometry;
}

test('streamed bounds match first-draw sorting for empty, sparse and remeshed terrain', () => {
  const mesher = new LowPolyMesher();
  const chunk = new Chunk(1023, 127, null);
  assert.equal(mesher.buildStreamedChunkMeshData(chunk).boundingSphere, undefined);
  for (const [x, y, z] of [[8, 17, 1], [15, 255, 6], [0, 0, 15]]) {
    chunk.setLocalBlock(x, y, z, BlockTypes.COLOR_BLOCK, 0x224466, 61);
    const data = structuredClone(mesher.buildStreamedChunkMeshData(chunk));
    const streamed = mesher.createChunkMeshFromData(chunk, data).children[0] as THREE.Mesh;
    const local = meshGeometry(chunk);
    local.computeBoundingSphere();
    assert.ok(streamed.geometry.boundingSphere?.equals(local.boundingSphere!));
    for (const name of ['position', 'normal', 'color'] as const) {
      const actual = streamed.geometry.getAttribute(name), expected = local.getAttribute(name);
      assert.equal(actual.itemSize, expected.itemSize);
      assert.equal(actual.normalized, expected.normalized);
      assert.deepEqual(actual.array, expected.array);
    }
    assert.equal(streamed.geometry.getAttribute('normal').array, data.normals);
    assert.equal(streamed.geometry.getAttribute('position').array, data.positions);
    assert.ok(streamed.geometry.index!.array instanceof Uint32Array);
    assert.deepEqual([...streamed.geometry.index!.array], [...local.index!.array]);
    assert.deepEqual(streamed.geometry.groups, local.groups);
  }
});

test('chunk meshing uses indexed quads and preserves internal-face culling', () => {
  const chunk = new Chunk(0, 0, null);
  chunk.setLocalBlock(4, 5, 6, BlockTypes.COLOR_BLOCK, 0x48dbfb);
  chunk.setLocalBlock(5, 5, 6, BlockTypes.COLOR_BLOCK, 0x48dbfb);

  const geometry = meshGeometry(chunk);
  assert.ok(geometry.index);
  assert.equal(geometry.index.count, 10 * 6, 'two adjacent cubes expose ten quads');
  assert.equal(geometry.getAttribute('position').count, 10 * 4, 'each quad reuses four indexed vertices');
  assert.equal(geometry.getAttribute('normal').count, 10 * 4);
  assert.equal(geometry.getAttribute('color').count, 10 * 4);
  assert.ok(geometry.getAttribute('position').array instanceof Float32Array);
  assert.ok(geometry.getAttribute('normal').array instanceof Int8Array);
  assert.equal(geometry.getAttribute('normal').normalized, true);
  assert.ok(geometry.getAttribute('color').array instanceof Uint8Array);
  assert.equal(geometry.getAttribute('color').normalized, true);
  assert.equal(geometry.getAttribute('normal').itemSize, 4);
  assert.equal(geometry.getAttribute('color').itemSize, 4);
  assert.ok(geometry.index.array instanceof Uint16Array);
});

test('detailed chunk meshes keep default and emissive terrain in separate material groups', () => {
  const chunk = new Chunk(0, 0, null);
  chunk.setLocalBlock(2, 5, 2, BlockTypes.COLOR_BLOCK, 0x224466, 0);
  chunk.setLocalBlock(5, 5, 2, BlockTypes.COLOR_BLOCK, 0x88ccff, 1);

  const group = new LowPolyMesher().buildChunkMesh(chunk);
  const mesh = group.children[0] as THREE.Mesh;
  assert.equal(Array.isArray(mesh.material), true);
  assert.deepEqual(mesh.geometry.groups.map(({ count, materialIndex }) => ({ count, materialIndex })), [
    { count: 36, materialIndex: 0 },
    { count: 36, materialIndex: 1 },
  ]);
  assert.equal((mesh.material as THREE.Material[])[1].type, 'MeshBasicNodeMaterial');
});

test('generated neighboring chunks cull their shared boundary faces', () => {
  const chunks = new Map<string, Chunk>();
  const world = {
    worldToChunkCoords(wx: number, wz: number) {
      return {
        cx: Math.floor(wx / CHUNK_SIZE_X),
        cz: Math.floor(wz / CHUNK_SIZE_Z)
      };
    },
    getChunk(cx: number, cz: number) {
      return chunks.get(`${cx},${cz}`);
    },
    markChunkDirty() {}
  };
  const center = new Chunk(0, 0, world);
  const east = new Chunk(1, 0, world);
  center.hasGenerated = true;
  east.hasGenerated = true;
  chunks.set('0,0', center);
  chunks.set('1,0', east);
  center.setLocalBlock(CHUNK_SIZE_X - 1, 8, 4, BlockTypes.COLOR_BLOCK);
  east.setLocalBlock(0, 8, 4, BlockTypes.COLOR_BLOCK);

  const geometry = meshGeometry(center);
  assert.equal(geometry.index?.count, 5 * 6, 'the occupied east neighbor hides the shared face');
});

test('missing procedural neighbors receive an opaque cut face', () => {
  const chunks = new Map<string, Chunk>();
  const world = {
    terrainGen: { sampleHeight: () => 8 },
    worldToChunkCoords(wx: number, wz: number) {
      return {
        cx: Math.floor(wx / CHUNK_SIZE_X),
        cz: Math.floor(wz / CHUNK_SIZE_Z)
      };
    },
    getChunk(cx: number, cz: number) {
      return chunks.get(`${cx},${cz}`);
    },
    markChunkDirty() {}
  };
  const center = new Chunk(0, 0, world);
  center.hasGenerated = true;
  chunks.set('0,0', center);
  center.setLocalBlock(CHUNK_SIZE_X - 1, 8, 4, BlockTypes.COLOR_BLOCK);

  const geometry = meshGeometry(center);
  assert.equal(
    geometry.index?.count,
    6 * 6,
    'the east face must remain visible until real neighboring geometry exists'
  );
});

test('temporary chunk-edge faces merge vertically without leaving a gap', () => {
  const world = {
    worldToChunkCoords(wx: number, wz: number) {
      return {
        cx: Math.floor(wx / CHUNK_SIZE_X),
        cz: Math.floor(wz / CHUNK_SIZE_Z)
      };
    },
    getChunk() {
      return null;
    },
    markChunkDirty() {}
  };
  const chunk = new Chunk(0, 0, world);
  chunk.hasGenerated = true;
  for (let y = 0; y < 16; y++) {
    chunk.setLocalBlock(CHUNK_SIZE_X - 1, y, 4, BlockTypes.COLOR_BLOCK, 0x48dbfb);
  }

  const geometry = meshGeometry(chunk);
  const positions = geometry.getAttribute('position').array as Float32Array;
  const normals = geometry.getAttribute('normal').array as Int8Array;
  const eastFaceY: number[] = [];
  for (let vertex = 0; vertex < normals.length / 4; vertex++) {
    if (normals[vertex * 4] !== 127) continue;
    eastFaceY.push(positions[vertex * 3 + 1]);
  }

  assert.deepEqual(eastFaceY.sort((a, b) => a - b), [0, 0, 16, 16]);
});

test('chunk occupancy bounds shrink lazily and constrain meshing height', () => {
  const chunk = new Chunk(0, 0, null);
  assert.equal(chunk.getOccupiedYRange(), null);

  chunk.setLocalBlock(2, 5, 3, BlockTypes.COLOR_BLOCK);
  chunk.setLocalBlock(2, 200, 3, BlockTypes.COLOR_BLOCK);
  assert.deepEqual(chunk.getOccupiedYRange(), { min: 5, max: 200 });

  chunk.setLocalBlock(2, 200, 3, BlockTypes.AIR);
  assert.deepEqual(chunk.getOccupiedYRange(), { min: 5, max: 5 });

  const group = new LowPolyMesher().buildChunkMesh(chunk);
  assert.equal(group.userData.occupiedMinY, 5);
  assert.equal(group.userData.occupiedMaxY, 6);
});

test('large exposed meshes promote their index buffer to 32 bits', () => {
  const chunk = new Chunk(0, 0, null);
  for (let ly = 0; ly < CHUNK_SIZE_Y; ly++) {
    for (let lz = 0; lz < CHUNK_SIZE_Z; lz++) {
      for (let lx = 0; lx < CHUNK_SIZE_X; lx++) {
        if ((lx + ly + lz) % 2 === 0) {
          chunk.setLocalBlock(lx, ly, lz, BlockTypes.COLOR_BLOCK);
        }
      }
    }
  }

  const geometry = meshGeometry(chunk);
  assert.ok(geometry.getAttribute('position').count > 0xffff);
  const positions = geometry.getAttribute('position').array as Float32Array;
  let maximumPosition = 0;
  for (const value of positions) maximumPosition = Math.max(maximumPosition, value);
  assert.equal(
    maximumPosition,
    CHUNK_SIZE_Y,
    'the compact position format must retain the top boundary at y=256'
  );
  assert.ok(geometry.index?.array instanceof Uint32Array);
  const maxIndex = geometry.index
    ? geometry.index.array.reduce((maximum, value) => Math.max(maximum, value), 0)
    : 0;
  assert.equal(maxIndex, geometry.getAttribute('position').count - 1);
});
