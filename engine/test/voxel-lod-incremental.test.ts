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
import { voxelFaceVisibility } from '../src/render/VoxelFaceVisibility.ts';
import { bendTorusPoint, setWorldProjection } from '../src/torus/TorusWorld.ts';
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

test('far detail refines coarse bricks before the normal boundary and yields first to the face budget', () => {
  const planner = prepare([mip(8, 4, 1), mip(16, 1, 1), mip(32, 1, 1)]);
  const select = (farDetail: boolean, faceBudget = 4, fixedCellSize?: number) => {
    const stream = planner.build({ ...view, camera: [-198, 32, 32], farDetail, faceBudget, fixedCellSize }, true);
    let step = stream.next(), published = 0;
    while (!step.done) {
      if (step.value) published++;
      step = stream.next();
    }
    assert.equal(step.value.effectiveAreaPx2, view.area);
    return [step.value.faces, published];
  };
  assert.deepEqual(select(false), [1, 16]);
  assert.deepEqual(select(true), [4, 1]);
  assert.deepEqual(select(true), [4, 0]);
  assert.deepEqual(select(true, 1), [1, 1], 'drop bonus, not base quality');
  assert.deepEqual(select(true, 1), [1, 0]);
  assert.deepEqual(select(true), [4, 1]);
  assert.deepEqual(select(false), [1, 1], 'switching quality without moving resets the extension');
  assert.deepEqual(select(true, 4, 16), [1, 0]);
  assert.throws(() => select(true, 1, 8), /Fixed LOD reference exceeds face budget/);
});

test('a partial budget cut keeps the closest far upgrade without a second publication', () => {
  const planner = prepare([mip(8, 4, 2), mip(16, 1, 2), mip(32, 1, 2)]);
  const select = (faceBudget: number) => {
    const stream = planner.build({ ...view, camera: [-191, 32, 32], farDetail: true, faceBudget }, true);
    let step = stream.next(), publications = 0;
    while (!step.done) {
      if (step.value) publications++;
      step = stream.next();
    }
    const sizes = [...planner['zones'].get('0,0')!.bricks.values()].map(b => b.size);
    return [step.value.faces, publications, ...sizes];
  };
  assert.deepEqual(select(8), [8, 16, 8, 8]);
  assert.deepEqual(select(5), [5, 1, 8, 16]);
  assert.deepEqual(select(5), [5, 0, 8, 16]);
  assert.deepEqual(select(8), [8, 1, 8, 8]);
});

test('direction grouping preserves every sparse face and its order within the same orientation', () => {
  const level = mip(8, 48, 2), data = new DataView(level.faces.buffer);
  for (let i = 0; i < 96; i++) {
    const at = i * 16;
    data.setUint16(at, (8 + i % 48) * 8, true);
    data.setUint16(at + 4, (8 + Math.floor(i / 48) * 64) * 8, true);
    level.faces[at + 10] = Math.floor(i % 48 / 8);
  }
  const planner = prepare([level]), tile = updates(planner, 8)[0];
  assert.ok('parts' in tile);
  const part = tile.parts[0];
  const reference = [...planner.build({ ...view, fixedCellSize: 8 })].find(t => !!t)!;
  const order = Array.from(reference.direction.keys()).sort((a, b) => reference.direction[a] - reference.direction[b]);
  const attrs = unpackVoxelAttributes(part.arenaRecords, part.count);
  assert.equal(part.count, 96);
  for (const [i, original] of order.entries()) {
    assert.equal(attrs.voxelDirection.getX(i), Math.floor(i / 16));
    assert.equal(attrs.voxelEmission.getX(i), reference.emission[original]);
    assert.deepEqual(Array.from(attrs.voxelOffset.array.slice(3*i, 3*i+3)), Array.from(reference.offset.slice(3*original, 3*original+3)));
    assert.deepEqual(Array.from(attrs.color.array.slice(4*i, 4*i+3)), Array.from(reference.color.slice(3*original, 3*original+3)));
  }
  for (let i = 7; i < part.visibility.length; i += 12) assert.ok(part.visibility[i] < .001, 'tight flat cone');
});

test('a short run cannot mix orientations in the next full block or lose a tail face', () => {
  // 19 faces per direction. Six pure blocks followed by 18 interleaved faces.
  const level = mip(4, 57, 2), data = new DataView(level.faces.buffer);
  for (let i = 0; i < 114; i++) {
    data.setUint16(i * 16, (4 + i % 32) * 8, true);
    data.setUint16(i * 16 + 4, (4 + Math.floor(i / 57) * 64) * 8, true);
    level.faces[i * 16 + 10] = i % 6;
    level.faces[i * 16 + 11] = i;
  }
  const tile = updates(prepare([level]), 4)[0];
  assert.ok('parts' in tile);
  const part = tile.parts[0], attributes = unpackVoxelAttributes(part.arenaRecords, part.count);
  assert.equal(part.count, 114);
  for (let i = 0; i < part.count; i++) {
    const original = i < 96 ? Math.floor(i / 16) + (i % 16) * 6 : i;
    assert.equal(attributes.voxelDirection.getX(i), original % 6);
    assert.equal(attributes.voxelEmission.getX(i), original);
  }
});

test('Ultra only republishes a changed column of a medium-density tile', () => {
  const planner = prepare([mip(4, 760), mip(8, 400)]);
  const render = (x: number) => [...planner.build({ ...view, farDetail: true, camera: [x, 32, 32] }, true)]
    .filter((t): t is VoxelLodUpdate => !!t);
  const first = render(64)[0];
  assert.ok('parts' in first && first.split);
  assert.equal(first.count, 3040);
  const next = render(-55)[0];
  assert.ok(next && 'parts' in next && next.split);
  assert.equal(next.count, 400);
  assert.equal(render(-55).length, 0);
});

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

test('projected terrain error coarsens smooth bricks but preserves detail, height and fixed references', () => {
  const levels = [mip(1, 100, 1), mip(2, 20, 1)];
  const faces = (screenError: boolean, fixedCellSize?: number) => {
    const planner = prepare(levels);
    // 64 m brick with its nearest point about 15 m from this camera.
    const stream = planner.build({ ...view, camera: [32, 32, 103], focal: 64, screenError, fixedCellSize });
    let step = stream.next();
    while (!step.done) step = stream.next();
    return step.value.faces;
  };
  assert.equal(faces(true), 100, 'emissive detail');
  for (const level of levels) for (let i = 11; i < level.faces.length; i += 16) level.faces[i] = 0;
  assert.equal(faces(false), 100);
  assert.equal(faces(true), 20);
  assert.equal(faces(true, 1), 100);
  levels[1].faces[2] += 32;
  assert.equal(faces(true), 100, 'height discrepancy larger than the candidate cell');
});

test('adaptive LOD detects disappearing ridges, holes and small lights even with unchanged min/max', () => {
  const levels = [mip(1, 100, 1), mip(2, 20, 1)];
  for (const level of levels) for (let i = 11; i < level.faces.length; i += 16) level.faces[i] = 0;
  const selected = () => {
    const stream = prepare(levels).build({ ...view, camera: [32, 32, 103], focal: 64, screenError: true });
    let step = stream.next();
    while (!step.done) step = stream.next();
    return step.value.faces;
  };
  const [fine, coarse] = levels.map(m => new DataView(m.faces.buffer));
  // Both layers have a 3 m ridge within the first 16 m footprint.
  for (const data of [fine, coarse]) data.setUint16(2, 24, true);
  assert.equal(selected(), 20);
  fine.setUint16(16 * 18 + 2, 24, true);
  assert.equal(selected(), 100, 'second ridge exists only in the detailed source');
  fine.setUint16(16 * 18 + 2, 8, true);
  coarse.setUint16(16, 40 * 8, true);
  assert.equal(selected(), 100, 'a previously empty footprint becomes solid');
  coarse.setUint16(16, 8, true);
  fine.setUint8(11, 148);
  assert.equal(selected(), 100, 'the coarser level loses a light');
});

test('unchanged packed tiles skip emission but rebakes, projection and attribute switches republish', () => {
  const planner = prepare();
  const build = (options: Partial<VoxelLodView>, packed = true) =>
    [...planner.build({ ...view, fixedCellSize: 2, ...options }, packed)].filter(Boolean);
  assert.equal(build({}).length, 16);
  assert.equal(build({ camera: [36, 32, 32] }).length, 0);
  assert.equal(build({ bakeRevision: 1 }).length, 16);
  assert.equal(build({ bakeRevision: 1 }).length, 0);
  assert.equal(build({ bakeRevision: 1, projection: 'torus' }).length, 16);
  assert.equal(build({ bakeRevision: 1, projection: 'torus' }, false).length, 16);
  assert.equal(build({ bakeRevision: 1, projection: 'torus' }).length, 16);
});

test('budget probes keep the nearest brick fine and recover after the budget is restored', () => {
  const planner = prepare([mip(1, 100), mip(2, 20)]);
  function plan(faceBudget: number) {
    const stream = planner.build({ ...view, faceBudget, screenError: true }, true);
    const packets: VoxelLodUpdate[] = [];
    let step = stream.next();
    while (!step.done) {
      if (step.value) packets.push(step.value);
      step = stream.next();
    }
    return { packets, ...step.value };
  }
  const tight = plan(160);
  assert.equal(tight.faces, 160);
  assert.ok(tight.effectiveAreaPx2 > view.area);
  const tile = tight.packets.find(t => t.tile === 0);
  assert.ok(tile && 'parts' in tile);
  const records = tile.parts[0].arenaRecords;
  assert.equal(records[1] >>> 16, 8);
  assert.equal(records[100 * 4 + 1] >>> 16, 16);
  assert.equal(plan(160).packets.length, 0);
  const expanded = plan(400);
  assert.equal(expanded.effectiveAreaPx2, view.area);
  assert.equal(expanded.faces, 320);
  assert.equal(expanded.packets.length, 1);
});

test('packed visibility matches analytic torus corners at seams and fractional offsets', () => {
  for (const [x, z] of [[0, 0], [16, 2], [31, 3]]) {
    const planner = new VoxelLodPlanner();
    const level = mip(1, 96);
    const dv = new DataView(level.faces.buffer);
    for (let i = 0; i < level.faces.length / 16; i++) {
      const at = i * 16;
      dv.setUint16(at, 511 * 8 - (i % 4), true);
      dv.setUint16(at + 2, 64 * 8 + i, true);
      dv.setUint16(at + 4, 511 * 8 - (i % 3), true);
      level.faces[at + 10] = i % 6;
    }
    Array.from(planner.install({ key: 'edge', token: 1, x, z, mips: [level] }));
    const built = [...planner.build({ ...view, projection: 'torus', fixedCellSize: 1 }, true)];
    let faces = 0;
    for (const tile of built) {
      if (!tile || !('parts' in tile)) continue;
      for (const part of tile.parts) {
        if (!part.count) continue;
        faces += part.count;
        const ref = voxelFaceVisibility({ count: part.count, records: part.arenaRecords },
          x * 512, z * 512, bendTorusPoint);
        let result = ref.next();
        while (!result.done) result = ref.next();
        assert.deepEqual(part.visibility, result.value);
      }
    }
    assert.equal(faces, level.faces.length / 16);
  }
});
