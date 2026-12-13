import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import * as THREE from 'three/webgpu';
import { VoxelLodPlanner, voxelTileBytes, voxelTileTransfers, type VoxelLodView,
  type VoxelLodUpdate } from '../src/render/VoxelLodPlanner.ts';
import { unpackVoxelAttributes } from '../src/render/VoxelFaceArena.ts';
import { VoxelVisibilityTree } from '../src/render/VoxelVisibilityTree.ts';
import { DistantVoxelLayer } from '../src/render/DistantVoxelLayer.ts';
import { TerrainHandoff } from '../src/render/TerrainHandoff.ts';
import { setWorldProjection } from '../src/torus/TorusWorld.ts';
import { NodeVoxelLodWorker } from './helpers/voxel-lod-worker.ts';
import { createVoxelLodService, type VoxelLodResponse } from '../src/render/VoxelLodService.ts';

function mip(cellSize: number, count: number, columns = 4) {
  const faces = new Uint8Array(count * columns * 16), data = new DataView(faces.buffer);
  for (let c = 0; c < columns; c++) for (let i = 0; i < count; i++) {
    const at = (count*c + i)*16;
    data.setUint16(at, ((c >> 1)*64 + i%30)*8, true);
    data.setUint16(at+2, 8, true);
    data.setUint16(at+4, ((c & 1)*64 + Math.floor(i/30))*8, true);
    data.setUint16(at+6, cellSize*8, true);
    data.setUint16(at+8, cellSize*8, true);
    faces.set([3, i%2 ? 0 : 245, i%256, 155, 255], at+10);
  }
  return { cellSize, faces };
}

const view: VoxelLodView = { projection: 'flat', camera: [32,32,32], focal: 64, area: 64,
  hasView: true, faceBudget: 100000, distance: 32768 };
const mips = [mip(1,1536), mip(2,400), mip(4,760), mip(64,0)];
function prepare(levels = mips) {
  const planner = new VoxelLodPlanner();
  Array.from(planner.install({ key: '0,0', token: 1, x: 0, z: 0, mips: levels }));
  return planner;
}
function updates(planner: VoxelLodPlanner, fixedCellSize?: number) {
  return [...planner.build({ ...view, fixedCellSize }, true)].filter((t): t is VoxelLodUpdate => !!t);
}

test('packed worker deltas cover changed columns, preserve empty replacements and use hysteresis', () => {
  const planner = prepare();
  const first = updates(planner, 1);
  assert.equal(first.length, 16);
  const tile = first[0];
  assert.ok('parts' in tile && tile.split);
  assert.deepEqual(tile.parts.map(p => p.column), [0,1,2,3]);
  assert.equal(tile.count, 6144);
  assert.deepEqual(updates(planner, 1), []);
  const delta = updates(planner);
  assert.equal(delta.length, 1);
  const changed = delta[0];
  assert.ok('parts' in changed && changed.split);
  assert.deepEqual(changed.parts.map(p => p.column), [3]);
  assert.equal(changed.count, 400);
  const middle = updates(planner, 4)[0];
  assert.ok('parts' in middle && middle.split);
  const sparse = updates(planner, 2)[0];
  assert.ok('parts' in sparse && !sparse.split);
  assert.equal(sparse.parts.length, 1);
  const again = updates(planner, 4)[0];
  assert.ok('parts' in again && !again.split);
  const dense = updates(planner, 1)[0];
  assert.ok('parts' in dense && dense.split && dense.parts.length === 4);
  const disappearing = prepare([mip(1,1536), mip(2,400,3), mip(64,0)]);
  updates(disappearing, 1);
  const empty = updates(disappearing)[0];
  assert.ok('parts' in empty && empty.split);
  assert.deepEqual(empty.parts.map(p => [p.column,p.count]), [[3,0]]);
  assert.equal(voxelTileBytes(empty), 0);
});

test('worker transfers a single face representation and identical bounds and tree nodes', () => {
  const planner = prepare(), packed = updates(planner, 1)[0];
  assert.ok('parts' in packed);
  const buffers = voxelTileTransfers(packed);
  assert.equal(buffers.length, 12);
  assert.equal(voxelTileBytes(packed), packed.parts.reduce((bytes, p) =>
    bytes + 16*p.count + p.visibility.byteLength + p.tree.byteLength, 0));
  const copy = structuredClone(packed, { transfer: buffers });
  assert.ok(buffers.every(b => b.byteLength === 0));
  const reference = [...planner.build({ ...view, fixedCellSize: 1 })].find(t => !!t);
  assert.ok(reference && !reference.arenaRecords);
  for (const part of copy.parts) {
    assert.ok(!('offset' in part));
    assert.deepEqual(new VoxelVisibilityTree(part.visibility, part.tree), new VoxelVisibilityTree(part.visibility));
    const start = part.column * part.count, end = start + part.count;
    assert.deepEqual(part.visibility, reference.visibility!.subarray(start/16*12, end/16*12));
    const attrs = unpackVoxelAttributes(part.arenaRecords, part.count);
    assert.deepEqual(Array.from(attrs.voxelOffset.array), Array.from(reference.offset.subarray(start*3,end*3)));
    assert.deepEqual(Array.from(attrs.voxelSpan.array), Array.from(reference.span.subarray(start*2,end*2)));
    assert.deepEqual(Array.from(attrs.voxelDirection.array), Array.from(reference.direction.subarray(start,end)));
    assert.deepEqual(Array.from(attrs.voxelEmission.array), Array.from(reference.emission.subarray(start,end)));
    assert.deepEqual(Array.from(attrs.color.array).filter((_,i) => i%4 !== 3), Array.from(reference.color.subarray(start*3,end*3)));
  }
});

test('real worker keeps unmodified columns, fades layout changes together and restores unmerged attributes', async t => {
  setWorldProjection('flat');
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => new NodeVoxelLodWorker() });
  t.after(() => { layer.dispose(); handoff.texture.dispose(); setWorldProjection('torus'); });
  layer.setMergedBuffersEnabled(true);
  layer.setIdleMaintenanceEnabled(true);
  layer.install({ zoneX: 0, zoneZ: 0, seed: 42, terrainGeneratorVersion: 3, sourceTerrainRevision: 1,
    zoneSizeChunks: 32, samplesPerChunkAxis: 16, sampleSize: 1,
    heightsMicro: new Uint16Array(), colors: new Uint8Array(), voxelMips: mips });
  const frustum = new THREE.Frustum();
  for (const p of frustum.planes) p.setComponents(0,0,0,1);
  const meshes = () => layer.group.children.filter(m => m.userData.voxelArenaCompatible) as THREE.Mesh[];
  async function settle(size: number | undefined, expected: number, checkFade = false) {
    const deadline = performance.now() + 5000;
    layer.setFixedCellSizeForBenchmark(size);
    let sawFade = false;
    do {
      layer.updateView(frustum, new THREE.Vector3(...view.camera), view.focal, view.area, view.distance, view.faceBudget);
      assert.equal(layer.preparationError, null);
      assert.ok(performance.now() < deadline);
      if (checkFade && layer.hasPendingTransitions) {
        const active = meshes().filter(m => !m.name.includes('previous'));
        assert.equal(active.length, 4);
        assert.ok(active.every(m => m.userData.terrainCoverage.y === active[0].userData.terrainCoverage.y));
        sawFade = true;
      }
      await delay(4);
    } while (layer.hasPendingWork || layer.hasPendingTransitions);
    if (checkFade) assert.ok(sawFade);
    assert.equal(layer.getZoneReadyMask(0,0), 0xffff);
    assert.equal(layer.group.userData.voxelArenaStats.residentFaces, expected);
    assert.equal(layer.group.userData.voxelLodStats.faces, expected);
  }
  await settle(1,6144);
  const previous = meshes();
  assert.equal(previous.length, 4);
  await settle(undefined,5008);
  assert.equal(meshes().filter(m => previous.includes(m)).length, 3);
  await settle(2,1600);
  assert.equal(meshes().length, 1);
  await settle(1,6144,true);
  layer.setMergedBuffersEnabled(false);
  assert.ok(meshes().every(m => m.geometry.getAttribute('voxelOffset').count === 1536));
});

test('prefetch cannot publish a second packet or completion before acknowledgement', async t => {
  const responses: VoxelLodResponse[] = [];
  const service = createVoxelLodService(response => responses.push(response), 1000);
  t.after(() => service.dispose());
  for (let x = 0; x < 5; x++) {
    const key = String(x);
    service.handle({ type: 'begin', x, z: 0, token: 1, key, levels: [{cellSize:64,length:0}] });
    service.handle({ type: 'end', token: 1, key });
  }
  service.handle({ type: 'build', id: 1, view, arena: true });
  for (let i = 0; i < 3; i++) {
    for (let tries = 0; responses.length <= i && tries < 100; tries++) await delay(5);
    service.handle({ type: 'ack', id: 2 });
    await delay(10);
    assert.equal(responses.length, i+1);
    assert.equal(responses[i].type, i === 2 ? 'done' : 'tiles');
    service.handle({ type: 'ack', id: 1 });
  }
});
