import assert from 'node:assert/strict';
import test from 'node:test';
import { fitVoxelPlane, summarizeVoxelZone } from '../src/render/VoxelBrickBounds.ts';
import { VoxelLodPlanner, type VoxelLodView } from '../src/render/VoxelLodPlanner.ts';
import { meshVoxelBrick } from '../src/worldgen/VoxelSurfaceGenerator.ts';
import { TERRAIN_GENERATOR_ASTRA } from '../src/worldgen/astra63/AstraSpec.ts';

function slab() {
  const heightsMicro = new Uint16Array(128 * 128), minHeightsMicro = new Uint16Array(heightsMicro.length);
  for (let x = 3; x < 11; x++) for (let z = 5; z < 12; z++) {
    minHeightsMicro[x * 128 + z] = 684;
    heightsMicro[x * 128 + z] = 690;
  }
  const faces = new Uint8Array(6 * 16), data = new DataView(faces.buffer);
  meshVoxelBrick(new Uint32Array([0x80123456]), 1, 64, [0, 64, 0], (x, y, z, w, h, dir) => {
    for (const [i, n] of [x, y, z, w, h].entries()) data.setUint16(16 * dir + 2 * i, n * 8, true);
    faces[16 * dir + 10] = dir;
  });
  return { zoneX: 0, zoneZ: 0, seed: 42, terrainGeneratorVersion: 3, sourceTerrainRevision: 1,
    samplesPerChunkAxis: 4, zoneSizeChunks: 32, sampleSize: 4, heightsMicro, minHeightsMicro,
    colors: new Uint8Array(3 * heightsMicro.length), voxelMips: [{ cellSize: 64, faces }] };
}

test('a coarse floating platform keeps its thickness, footprint and six joined faces in both paths', () => {
  const zone = slab(), original = zone.voxelMips[0].faces.slice();
  const { bounds } = summarizeVoxelZone(zone);
  assert.ok(bounds);
  assert.equal(bounds.byteLength, 3072);
  const lo = [96, 684, 160], hi = [352, 690, 384];
  assert.deepEqual([...bounds.slice(48, 54)], [...lo, ...hi]);
  const planner = new VoxelLodPlanner();
  Array.from(planner.install({ key: '0,0', x: 0, z: 0, token: 1, mips: zone.voxelMips, brickBounds: bounds }));
  const view: VoxelLodView = { projection: 'flat', camera: [500, 50, 10], focal: 360,
    area: 48, faceBudget: 100, distance: 10000, hasView: true, farDetail: true };
  const tile = Array.from(planner.build(view)).find(t => t && t.count)!;
  assert.equal(tile.count, 6);
  assert.deepEqual(tile.flatBounds, [12, 44, 20, 48]);
  const update = Array.from(planner.build(view, true)).find(t => t && t.count)!;
  assert.ok('parts' in update);
  const { arenaRecords, visibility } = update.parts[0];
  assert.deepEqual(visibility, tile.visibility);
  for (let dir = 0; dir < 6; dir++) {
    const axis = dir >> 1, u = (axis + 1) % 3, v = (axis + 2) % 3;
    const p = lo.slice();
    if (dir & 1) p[axis] = hi[axis];
    const span = [hi[u] - lo[u], hi[v] - lo[v]];
    assert.deepEqual([...tile.offset.slice(dir * 3, dir * 3 + 3)], p);
    assert.deepEqual([...tile.span.slice(dir * 2, dir * 2 + 2)], span);
    const [a, b, c] = arenaRecords.subarray(dir * 4, dir * 4 + 3);
    assert.deepEqual([a & 65535, a >>> 16, b & 65535, b >>> 16, c & 65535, c >>> 16], [...p, ...span, dir]);
  }
  const raw = Array.from(planner.build({ ...view, fixedCellSize: 64 }, true)).find(t => t && t.count)!;
  assert.ok('parts' in raw);
  assert.deepEqual(raw.parts[0].flatBounds, [0, 64, 0, 64]);
  assert.deepEqual(zone.voxelMips[0].faces, original);
});

test('bounds cross vertical brick seams, skip mixed grids and cannot invert a grid interval', () => {
  const zone = slab();
  zone.heightsMicro[0] = 2048;
  zone.minHeightsMicro[0] = 0;
  const { bounds } = summarizeVoxelZone(zone);
  for (let y = 0; y < 4; y++) {
    assert.equal(bounds![48 * y + 1], 0);
    assert.equal(bounds![48 * y + 4], 2048);
  }
  assert.equal(summarizeVoxelZone({ ...zone, terrainGeneratorVersion: TERRAIN_GENERATOR_ASTRA }).bounds, undefined);
  assert.equal(summarizeVoxelZone({ ...zone, minHeightsMicro: undefined }).bounds, undefined);
  for (const step of [32, 64, 128, 256, 512]) {
    for (let low = 0; low < 512; low++) for (const high of [low + 1, 512]) {
      let previous = -1;
      for (let p = 0; p <= 512; p += step) {
        const next = fitVoxelPlane(p, low, high, step);
        assert.ok(next > previous);
        if (low <= p && p <= high) assert.equal(next, p);
        previous = next;
      }
    }
  }
});
