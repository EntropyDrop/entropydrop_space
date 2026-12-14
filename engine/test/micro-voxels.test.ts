import { requireValue } from './fixtures.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { World } from '../src/voxel/World.ts';
import { BlockTypes } from '../src/voxel/BlockTypes.ts';
import { MicroVoxelLayer, MICRO_SIZE } from '../src/voxel/MicroVoxelLayer.ts';
import { ContraptionManager } from '../src/contraption/ContraptionManager.ts';

test('standard voxels retain arbitrary per-instance colors', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setBlock(2, 20, 2, BlockTypes.COLOR_BLOCK, false, '#12abef' as any);
  assert.equal(world.getBlock(2, 20, 2), BlockTypes.COLOR_BLOCK);
  assert.equal(world.getBlockColor(2, 20, 2), 0x12abef);
});

test('spoon subdivision replaces one standard voxel with exactly 8x8x8 cells', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setBlock(2, 20, 2, BlockTypes.COLOR_BLOCK, false, 0xff3366);
  assert.equal(world.subdivideBlock(2, 20, 2), 512);
  assert.equal(world.getBlock(2, 20, 2), BlockTypes.AIR);
  assert.equal(world.microVoxels.cells.size, 512);
  assert.equal(world.microVoxels.get(16, 160, 16), 0xff3366);
  world.microVoxels.updateMesh();

  const hit = world.raycastMicro(
    new THREE.Vector3(2.5, 20.5, 1),
    new THREE.Vector3(0, 0, 1),
    4
  );
  assert.equal(hit.hit, true);
  assert.equal(hit.kind, 'micro');
  assert.equal(hit.size, MICRO_SIZE);

  const axisHit = world.raycastMicro(
    new THREE.Vector3(1, 20, 2),
    new THREE.Vector3(1, 0, 0),
    4
  );
  assert.equal(axisHit.hit, true);
  assert.equal(axisHit.microPos.x, 16);
});

test('micro voxel edits rebuild only their dirty three-dimensional mesh partition', () => {
  const layer = new MicroVoxelLayer() as any;
  layer.set(1, 10, 1, 0xff0000);
  layer.set(161, 10, 1, 0x00ff00);
  assert.equal(layer.updateMesh(), true);
  assert.equal(layer.meshChunks.size, 2);

  const nearKey = layer.mesh.userData.microChunkKey;
  const farEntry = [...layer.meshChunks.entries()].find(([key]) => key !== nearKey);
  const nearGeometry = layer.meshChunks.get(nearKey).geometry;
  const farGeometry = farEntry[1].geometry;
  layer.set(2, 10, 1, 0x0000ff);
  assert.equal(layer.updateMesh(), true);

  assert.notEqual(layer.meshChunks.get(nearKey).geometry, nearGeometry);
  assert.equal(layer.meshChunks.get(farEntry[0]).geometry, farGeometry);
});

test('micro voxel meshes use aligned indexed attributes and metre-correct transforms', () => {
  const layer = new MicroVoxelLayer();
  layer.set(129, 10, 1, 0x48dbfb);
  layer.updateMesh();

  const mesh = layer.meshChunks.get('8,0,0')!;
  const geometry = mesh.geometry;
  assert.equal(geometry.getAttribute('position').count, 24);
  assert.equal(geometry.index?.count, 36);
  assert.ok(geometry.getAttribute('position').array instanceof Float32Array);
  assert.ok(geometry.getAttribute('normal').array instanceof Int8Array);
  assert.ok(geometry.getAttribute('color').array instanceof Uint8Array);
  assert.equal(geometry.getAttribute('normal').normalized, true);
  assert.equal(geometry.getAttribute('color').normalized, true);
  assert.equal(geometry.getAttribute('normal').itemSize, 4);
  assert.equal(geometry.getAttribute('color').itemSize, 4);
  assert.deepEqual(mesh.position.toArray(), [16, 0, 0]);
  assert.deepEqual(mesh.scale.toArray(), [MICRO_SIZE, MICRO_SIZE, MICRO_SIZE]);
});

test('micro terrain stores emissive material independently and splits render groups', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0x48dbfb, null, 0);
  layer.set(3, 10, 1, 0xff3366, null, 1);
  layer.updateMesh();

  assert.equal(layer.getMaterial(1, 10, 1), 0);
  assert.equal(layer.getMaterial(3, 10, 1), 1);
  const mesh = layer.meshChunks.get('0,0,0')!;
  assert.deepEqual(mesh.geometry.groups.map(({ count, materialIndex }) => ({ count, materialIndex })), [
    { count: 36, materialIndex: 0 },
    { count: 36, materialIndex: 1 },
  ]);
});

test('same-color micro voxels merge their coplanar exterior into greedy quads', () => {
  const layer = new MicroVoxelLayer();
  for (let mx = 1; mx <= 3; mx++) {
    for (let my = 10; my <= 12; my++) {
      for (let mz = 1; mz <= 3; mz++) layer.set(mx, my, mz, 0x48dbfb);
    }
  }
  layer.updateMesh();

  const geometry = layer.meshChunks.get('0,0,0')!.geometry;
  assert.equal(geometry.getAttribute('position').count, 24, 'a solid cuboid needs six merged quads');
  assert.equal(geometry.index?.count, 36);
});

test('dense micro mesh rebuilds yield to the render-frame budget and retain the previous mesh', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0x48dbfb);
  layer.updateMesh();
  const previousMesh = layer.mesh;

  for (let mx = 0; mx < 15; mx++) {
    for (let mz = 0; mz < 15; mz++) {
      for (let my = 0; my < 15; my++) layer.set(mx, my, mz, 0x48dbfb);
    }
  }

  assert.equal(layer.updateMesh(1, null, null, 0), false);
  assert.equal(layer.mesh, previousMesh, 'the last complete GPU mesh remains visible while rebuilding');

  let complete = false;
  let frames = 0;
  while (!complete && frames < 1_000) {
    complete = layer.updateMesh(1, null, null, 0.05);
    frames++;
  }
  assert.equal(complete, true);
  assert.ok(frames > 1, 'dense meshing should be distributed over multiple render budgets');
  assert.notEqual(layer.mesh, previousMesh);
  assert.equal(requireValue(layer.mesh).geometry.index?.count, 36);
});

test('micro mesh work is deferred until its standard chunk is active', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0xff0000);
  layer.set(129, 10, 1, 0x00ff00);

  assert.equal(layer.updateMesh(1, new Set(['0,0'])), true);
  assert.equal(layer.meshChunks.has('0,0,0'), true);
  assert.equal(layer.meshChunks.has('8,0,0'), false);

  assert.equal(layer.updateMesh(1, new Set(['1,0'])), true);
  assert.equal(layer.meshChunks.has('8,0,0'), true);
});

test('interactive micro edits are selected before ordinary queued mesh partitions', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0xff0000);
  layer.set(161, 10, 1, 0x00ff00);
  layer.prioritizeMeshAt(161, 1);

  assert.equal(
    layer.updateMesh(1, new Set(['0,0', '1,0'])),
    true,
  );
  assert.equal(layer.meshChunks.has('10,0,0'), true,
    'the partition touched by direct input should publish first');
  assert.equal(layer.meshChunks.has('0,0,0'), false,
    'ordinary background work should remain queued for the idle path');
});

test('interactive micro edits preempt an already active background mesh build', () => {
  const layer = new MicroVoxelLayer() as any;
  for (let mx = 1; mx < 19; mx++) {
    for (let mz = 1; mz < 19; mz++) layer.set(mx, 10, mz, 0xff0000);
  }

  assert.equal(layer.updateMesh(1, null, null, 0), false);
  assert.equal(layer.activeMeshBuild?.chunkKey, '0,0,0',
    'the ordinary partition should be paused mid-build');

  layer.set(161, 10, 1, 0x00ff00);
  layer.prioritizeMeshAt(161, 1);
  assert.equal(layer.activeMeshBuild, null,
    'direct input should return unrelated active work to the queue');

  assert.equal(layer.updateMesh(1), true);
  assert.equal(layer.meshChunks.has('10,0,0'), true,
    'the clicked partition should publish in the next available slice');
  assert.equal(layer.meshChunks.has('0,0,0'), false,
    'the preempted background partition should remain resumable');
});

test('world publishes local micro placement and destruction before idle streaming', () => {
  const world = new World(new THREE.Scene()) as any;
  world.setRenderDistance(3);
  world.updateChunksAround(0, 0);

  assert.equal(world.setMicroBlock(5, 1_000, 5, 0x48dbfb), true);
  assert.equal(world.microVoxels.meshChunks.size, 0);
  let placementFrames = 0;
  while (!world.microVoxels.meshChunks.has('0,0,62') && placementFrames < 8) {
    world.processInteractiveTerrainWork();
    placementFrames++;
  }
  assert.equal(world.microVoxels.meshChunks.has('0,0,62'), true,
    'placing a micro voxel should publish without requestIdleCallback');
  assert.ok(placementFrames < 8,
    'a sparse interactive partition should finish within a few foreground budgets');

  assert.equal(world.removeMicroBlock(5, 1_000, 5), true);
  assert.equal(world.processInteractiveTerrainWork(), true);
  assert.equal(world.microVoxels.meshChunks.has('0,0,62'), false,
    'destroying the last micro voxel should retire its mesh without idle time');
});

test('micro mesh chunks cull shared faces across their boundary', () => {
  const layer = new MicroVoxelLayer();
  layer.set(15, 10, 1, 0xff0000);
  layer.set(16, 10, 1, 0xff0000);
  layer.updateMesh();

  assert.equal(layer.meshChunks.get('0,0,0')?.geometry.index?.count, 30);
  assert.equal(layer.meshChunks.get('1,0,0')?.geometry.index?.count, 30);
});

test('micro voxel chunk replacement clears only the indexed target chunk', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0xff0000);
  layer.set(129, 10, 1, 0x00ff00);

  assert.equal(layer.clearChunk(0, 0), 1);
  assert.equal(layer.get(1, 10, 1), null);
  assert.equal(layer.get(129, 10, 1), 0x00ff00);
});

test('dense micro voxel chunk clearing is resumable', () => {
  const layer = new MicroVoxelLayer();
  for (let index = 0; index < 3_000; index++) {
    layer.set(index % 80, Math.floor(index / 6_400), Math.floor(index / 80) % 80, 0x48dbfb);
  }
  const cursor = layer.beginClearChunk(0, 0);

  assert.equal(layer.continueClearChunk(cursor, 1_000), false);
  assert.equal(layer.cells.size, 2_000);
  assert.equal(layer.continueClearChunk(cursor, 1_000), false);
  assert.equal(layer.cells.size, 1_000);
  assert.equal(layer.continueClearChunk(cursor, 1_000), false);
  assert.equal(layer.cells.size, 0);
  assert.equal(layer.continueClearChunk(cursor, 1_000), true);
});

test('remote micro replacement retains published collision until its mesh swaps', () => {
  const layer = new MicroVoxelLayer();
  layer.set(1, 10, 1, 0xff0000);
  layer.updateMesh();
  const cursor = layer.beginClearChunk(0, 0);
  layer.continueClearChunk(cursor);
  layer.set(2, 10, 1, 0x00ff00);
  layer.finalizeCollisionSnapshots(cursor.targetMeshChunks);

  assert.equal(layer.get(1, 10, 1), null, 'the incoming data view may already have removed the old cell');
  assert.equal(layer.getPublishedCollisionColor(1, 10, 1), 0xff0000,
    'physics must retain occupancy represented by the old mesh');
  assert.equal(layer.getPublishedCollisionColor(2, 10, 1), null,
    'new occupancy must wait for the matching mesh publication');

  layer.updateMesh();
  assert.equal(layer.getPublishedCollisionColor(1, 10, 1), null);
  assert.equal(layer.getPublishedCollisionColor(2, 10, 1), 0x00ff00,
    'mesh replacement and collision replacement should commit together');
});

test('cross-layer conversion can prepare a micro mesh without publishing it early', () => {
  const layer = new MicroVoxelLayer();
  const deferredChunks = new Set(['0,0']);
  layer.set(5, 100, 5, 0x48dbfb);

  assert.equal(layer.updateMesh(Infinity, null, null, Infinity, deferredChunks), true);
  assert.equal(layer.meshChunks.size, 0,
    'a subdivided micro mesh must wait while the old standard block is visible');
  assert.equal(layer.isDeferredPublicationReady('0,0'), true);

  const prepared: THREE.Mesh[] = [];
  assert.equal(layer.publishDeferredForStandardChunk('0,0', mesh => prepared.push(mesh)), 1);
  assert.equal(prepared.length, 1);
  assert.equal(layer.meshChunks.size, 1,
    'the prepared micro mesh should publish at the shared standard/micro commit point');
});

test('a cross-layer barrier also defers the adjacent boundary-face partition', () => {
  const layer = new MicroVoxelLayer();
  const deferredChunks = new Set(['0,0']);
  // The outside companion holds its own cell; an empty companion has no
  // geometry to defer and is not queued at all (checked below).
  layer.set(129, 100, 5, 0x22c55e);
  layer.updateMesh();
  assert.equal(layer.meshChunks.size, 1);
  layer.set(127, 100, 5, 0x48dbfb);
  layer.updateMesh(Infinity, new Set(['0,0', '1,0']), null, Infinity, deferredChunks);

  assert.equal(layer.meshChunks.size, 1,
    'neither side of a 16 m boundary may publish before the shared commit');
  const companionBefore = layer.meshChunks.get('8,0,6');
  assert.ok(companionBefore, 'the companion keeps its previous mesh');
  assert.equal(layer.publishDeferredForStandardChunk('0,0', () => {}), 1,
    'only partitions owned by the target standard chunk join its atomic commit');
  assert.equal(layer.meshChunks.size, 2,
    'the occupied target publishes while its outside companion keeps the old view');
  assert.equal(layer.meshChunks.get('8,0,6'), companionBefore);
  deferredChunks.delete('0,0');
  assert.equal(
    layer.updateMesh(Infinity, new Set(['0,0', '1,0']), null, Infinity, deferredChunks),
    true,
    'the outside companion should rebuild after the target commit instead of publishing early',
  );
});

test('an empty boundary companion is not queued for a rebuild', () => {
  const layer = new MicroVoxelLayer() as any;
  layer.set(127, 100, 5, 0x48dbfb);
  assert.deepEqual([...layer.dirtyMeshChunks], ['7,0,6'],
    'a partition without cells, mesh or collision data cannot change');
  layer.updateMesh();
  assert.equal(layer.meshChunks.size, 1);
  assert.equal(layer.dirty, false);
});

test('precomputed boundary companions match the per-barrier rule, including torus wraps', async () => {
  const { TORUS_SIZE_X, TORUS_SIZE_Z } = await import('../src/torus/TorusWorld.ts');
  const worldX = TORUS_SIZE_X * 8 / 16, worldZ = TORUS_SIZE_Z * 8 / 16, span = 8;
  const standardX = worldX / span, standardZ = worldZ / span;
  // The previous implementation, kept here as the reference.
  const participant = (barrierKey: string, meshKey: string) => {
    const [sx, sz] = barrierKey.split(',').map(Number); const [mx, mz] = meshKey.split(',').map(Number);
    const dx = ((mx - sx * span) % worldX + worldX) % worldX, dz = ((mz - sz * span) % worldZ + worldZ) % worldZ;
    const insideX = dx < span, insideZ = dz < span;
    const edgeX = dx === worldX - 1 || dx === span, edgeZ = dz === worldZ - 1 || dz === span;
    return (insideX && insideZ) || (edgeX && insideZ) || (insideX && edgeZ);
  };
  const reference = (barriers: Set<string>, meshKey: string) => {
    const [mx, mz] = meshKey.split(',').map(Number);
    if (barriers.has(`${Math.floor(mx / span)},${Math.floor(mz / span)}`)) return false;
    for (const barrier of barriers) if (participant(barrier, meshKey)) return true;
    return false;
  };
  let companions = 0;
  let seed = 7; const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let round = 0; round < 40; round++) {
    const layer = new MicroVoxelLayer() as any;
    const barriers = new Set<string>();
    // Mix seam-adjacent, clustered and random barriers.
    barriers.add(`${round % 2 ? 0 : standardX - 1},${round % 3 ? 0 : standardZ - 1}`);
    for (let i = 0; i < 1 + random(6); i++) barriers.add(`${(10 + random(4)) % standardX},${(20 + random(4)) % standardZ}`);
    barriers.add(`${random(standardX)},${random(standardZ)}`);
    layer.updateMesh(0, null, null, 0, barriers);
    const probes: string[] = [];
    for (const barrier of barriers) {
      const [sx, sz] = barrier.split(',').map(Number);
      for (let dx = -2; dx < span + 2; dx++) for (let dz = -2; dz < span + 2; dz++) {
        probes.push(`${((sx * span + dx) % worldX + worldX) % worldX},${((sz * span + dz) % worldZ + worldZ) % worldZ},${random(20)}`);
      }
    }
    for (let i = 0; i < 200; i++) probes.push(`${random(worldX)},${random(worldZ)},${random(20)}`);
    for (const probe of probes) {
      const expected = reference(barriers, probe);
      if (expected) companions++;
      assert.equal(layer.isOutsidePublicationCompanion(probe), expected, `${[...barriers]} ${probe}`);
    }
  }
  assert.ok(companions > 1000, `the probes must exercise real companions (${companions})`);
  const layer = new MicroVoxelLayer() as any;
  layer.updateMesh(0, null, null, 0, null);
  assert.equal(layer.isOutsidePublicationCompanion('8,0,0'), false, 'no barriers, no companions');
});

test('a newer inactive boundary companion cannot hold the target barrier', () => {
  const layer = new MicroVoxelLayer();
  const deferredChunks = new Set(['0,0']);
  layer.set(127, 100, 5, 0x48dbfb);
  layer.updateMesh(Infinity, new Set(['0,0', '1,0']), null, Infinity, deferredChunks);

  // This is inside the blocked outside companion partition, but not on its
  // shared edge, so only that inactive partition receives a newer revision.
  layer.set(129, 100, 5, 0x22c55e);
  assert.equal(layer.isDeferredPublicationReady('0,0', new Set(['0,0'])), true,
    'an inactive stale companion must not hold the active standard result forever');
  assert.equal(layer.publishDeferredForStandardChunk('0,0', () => {}), 1,
    'the still-current target partition should remain available for the atomic commit');
});

test('adjacent cross-layer barriers retain unique micro partition ownership', () => {
  const layer = new MicroVoxelLayer();
  const deferredChunks = new Set(['0,0', '1,0']);
  layer.set(127, 100, 5, 0x48dbfb);
  layer.set(128, 100, 5, 0x22c55e);
  layer.updateMesh(Infinity, new Set(['0,0', '1,0']), null, Infinity, deferredChunks);

  assert.equal(layer.isDeferredPublicationReady('0,0'), true);
  assert.equal(layer.isDeferredPublicationReady('1,0'), true);
  assert.equal(layer.publishDeferredForStandardChunk('0,0', () => {}), 1,
    'the first barrier must not capture its neighbour partition');
  assert.equal(layer.publishDeferredForStandardChunk('1,0', () => {}), 1,
    'the adjacent barrier must retain its own staged partition');
});

test('selected micro voxels become one programmable rigid body and can be restored', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  world.setBlock(3, 20, 3, BlockTypes.COLOR_BLOCK, false, 0x48dbfb);
  world.subdivideBlock(3, 20, 3);

  const manager = new ContraptionManager(scene, world, null, null);
  manager.setCornerA({ x: 3, y: 20, z: 3 });
  manager.setCornerB({ x: 3, y: 20, z: 3 });
  const contraption = manager.assembleSelection() as any;

  assert.ok(contraption);
  assert.equal(contraption.blocks.length, 512);
  assert.ok(contraption.blocks.every((block: import('../src/contraption/EntityTypes.ts').RuntimeVoxel) => block.size === MICRO_SIZE));
  assert.ok(Math.abs(contraption.voxelVolume - 1) < 1e-9);
  assert.equal(world.microVoxels.cells.size, 0);

  assert.equal(manager.disassembleContraption(contraption), true);
  assert.equal(world.microVoxels.cells.size, 512);
});

test('standard entities solidify without losing blocks above the legacy y=32 boundary', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null);
  world.setBlock(3, 40, 3, BlockTypes.COLOR_BLOCK, false, 0x48dbfb);
  manager.setCornerA({ x: 3, y: 40, z: 3 });
  manager.setCornerB({ x: 3, y: 40, z: 3 });

  const contraption = manager.assembleSelection() as any;
  assert.ok(contraption);
  assert.equal(world.getBlock(3, 40, 3), BlockTypes.AIR);
  assert.equal(manager.disassembleContraption(contraption), true);
  assert.equal(world.getBlock(3, 40, 3), BlockTypes.COLOR_BLOCK);
  assert.equal(world.getBlockColor(3, 40, 3), 0x48dbfb);
});

test('disassembly snaps rotated and off-grid standard, micro, and decorated entities coherently to the nearest grid', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null);

  // 1. Standard 2x1x1 entity rotated 90 deg around Y (even length -> exact integer Z centers)
  // plus sub-voxel translation: must preserve both adjacent cells with zero gaps or collapses.
  world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff4400);
  world.setBlock(11, 50, 10, BlockTypes.COLOR_BLOCK, false, 0x00aaff);
  world.setTerrainDecoration({ id: 'd_front', x: 10, y: 50, z: 10, color: 7, position: [0.25, 0, 0] });
  manager.setCornerA({ x: 10, y: 50, z: 10 });
  manager.setCornerB({ x: 11, y: 50, z: 10 });
  const bar = manager.assembleSelection() as any;
  assert.ok(bar);
  const rootBody = bar.getRigidBody(bar.rootComponentId);
  const rotY90 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  rootBody.quaternion.copy(rotY90);
  rootBody.position.add(new THREE.Vector3(0.18, -0.12, 0.0));
  bar.position.copy(rootBody.position);
  bar.quaternion.copy(rootBody.quaternion);
  bar.syncAllBodyTransforms();
  bar.updateTransform();

  assert.equal(manager.disassembleContraption(bar), true);
  const writtenStandard: Array<{ x: number; y: number; z: number; color: number }> = [];
  for (let x = 9; x <= 13; x++) {
    for (let y = 48; y <= 52; y++) {
      for (let z = 8; z <= 13; z++) {
        if (world.getBlock(x, y, z) === BlockTypes.COLOR_BLOCK) {
          writtenStandard.push({ x, y, z, color: world.getBlockColor(x, y, z) });
        }
      }
    }
  }
  assert.equal(writtenStandard.length, 2, 'rotated 2-block bar preserves both blocks without collapsing or splitting');
  assert.equal(writtenStandard[0].x, writtenStandard[1].x);
  assert.equal(writtenStandard[0].y, 50);
  assert.equal(writtenStandard[1].y, 50);
  assert.equal(Math.abs(writtenStandard[0].z - writtenStandard[1].z), 1, 'blocks stay adjacent along Z after 90 deg rotation');
  const redCell = writtenStandard.find(cell => cell.color === 0xff4400)!;
  const [boundDeco] = world.terrainDecorations.atAnchor(redCell.x, redCell.y, redCell.z);
  assert.ok(boundDeco, 'decoration stays anchored to its snapped block');
  assert.ok(Math.abs(boundDeco.position[2] + 0.25) < 1e-5, 'decoration follows rotated block coherently');

  // 2. Micro-only 2x1x1 bar rotated 90 deg and shifted off the 0.125 m grid
  const microWorld = new World(new THREE.Scene()) as any;
  const microManager = new ContraptionManager(new THREE.Scene(), microWorld, null, null);
  microWorld.setMicroBlock(24, 320, 24, 0x112233);
  microWorld.setMicroBlock(25, 320, 24, 0x445566);
  microManager.microSelection = [{ x: 24, y: 320, z: 24 }, { x: 25, y: 320, z: 24 }];
  const microBar = microManager.assembleSelection() as any;
  assert.ok(microBar);
  const microRoot = microBar.getRigidBody(microBar.rootComponentId);
  microRoot.quaternion.copy(rotY90);
  microRoot.position.add(new THREE.Vector3(0.03, -0.02, 0.0));
  microBar.position.copy(microRoot.position);
  microBar.quaternion.copy(microRoot.quaternion);
  microBar.syncAllBodyTransforms();
  microBar.updateTransform();

  assert.equal(microManager.disassembleContraption(microBar), true);
  assert.equal(microWorld.microVoxels.cells.size, 2, 'rotated micro bar preserves both adjacent micro voxels');
  const microCoords = [...microWorld.microVoxels.cells.keys()].map(key => key.split(',').map(Number));
  assert.equal(microCoords[0][0], microCoords[1][0]);
  assert.equal(microCoords[0][1], 320);
  assert.equal(microCoords[1][1], 320);
  assert.equal(Math.abs(microCoords[0][2] - microCoords[1][2]), 1);
});

test('bulk terrain cells mark exactly the partitions, cells and materials of per-cell edits', () => {
  const cells: number[] = [];
  const add = (x: number, y: number, z: number, color: number, material = 0) => cells.push(x, y, z, (material << 24) | color);
  // Partition faces on every axis, the world seam (x = z = 0) and the floor.
  for (const x of [0, 1, 15, 16, 127]) for (const y of [0, 15, 16, 31, 700]) for (const z of [0, 15, 16, 127]) {
    add(x, y, z, 0x204060 + x, (x + y + z) % 3 === 0 ? 2 : 0);
  }
  add(40, 40, 40, 0x111111); add(41, 40, 40, 0x222222);
  const packed = new Uint32Array(cells);
  const prepare = () => {
    const layer = new MicroVoxelLayer();
    layer.set(40, 40, 40, 0x111111); layer.set(41, 40, 40, 0x999999, 'part');
    layer.updateMesh();
    return layer;
  };
  const bulk = prepare(), single = prepare();
  const skip = (x: number, y: number, z: number) => !(x === 16 && y === 16 && z === 16);
  bulk.setPackedTerrainCells(0, 0, packed, skip);
  for (let i = 0; i < packed.length; i += 4) {
    if (!skip(packed[i], packed[i + 1], packed[i + 2])) continue;
    single.set(packed[i], packed[i + 1], packed[i + 2], packed[i + 3] & 0xffffff, null, packed[i + 3] >>> 24);
  }
  const state = (layer: any) => ({
    cells: [...layer.cells].sort(), materials: [...layer.materials].sort(), parts: [...layer.parts].sort(),
    dirty: [...layer.dirtyMeshChunks].sort(), collision: [...layer.collisionRevisions.keys()].sort(),
    chunkCells: [...layer.chunkCells].map(([key, set]: [string, Set<number>]) => [key, [...set].sort()]).sort(),
    revised: [...layer.chunkRevisions.keys()].sort(),
    published: [...layer.publishedCollisionSnapshots].map(([key, map]: [string, Map<number, number | null>]) => [key, [...map].sort()]).sort(),
  });
  assert.deepEqual(state(bulk), state(single));
  assert.equal(bulk.getPublishedCollisionColor(41, 40, 40), 0x999999, 'published picking keeps the old value');
});

test('string-keyed cell and material maps keep their exact historical key semantics', () => {
  const layer = new MicroVoxelLayer(), periodX = 1024 * 16 * 8;
  layer.set(-1, 40, 3, 0x112233, null, 2);            // stored wrapped, like before
  layer.set(5, 0, 6, 0x445566);
  layer.set(7, 8, 9, 0x778899, 'wheel');
  assert.equal(layer.cells.size, 3);
  assert.equal(layer.cells.get(`${periodX - 1},40,3`), 0x112233);
  assert.equal(layer.materials.get(`${periodX - 1},40,3`), 2);
  assert.equal(layer.materials.has('5,0,6'), false, 'default materials are not stored');
  for (const alias of ['-1,40,3', `${periodX - 1},40,3.0`, ` ${periodX - 1},40,3`, `${periodX - 1},40`, `${periodX - 1},40,3,0`, '5,0,6,', '05,0,6'])
    assert.equal(layer.cells.has(alias), false, `only the canonical key matches (${alias})`);
  assert.deepEqual([...layer.cells].sort(), [[`${periodX - 1},40,3`, 0x112233], ['5,0,6', 0x445566], ['7,8,9', 0x778899]].sort());
  assert.deepEqual([...layer.cells.keys()].sort(), [`${periodX - 1},40,3`, '5,0,6', '7,8,9'].sort());
  assert.deepEqual([...layer.cells.values()].sort(), [0x112233, 0x445566, 0x778899].sort());
  const visited: string[] = []; layer.cells.forEach((_color, cellKey) => visited.push(cellKey));
  assert.equal(visited.length, 3);
  assert.equal(layer.parts.get('7,8,9'), 'wheel');
  layer.set(7, 8, 9, 0x778899); assert.equal(layer.parts.has('7,8,9'), false, 'clearing a part');
  layer.delete(-1, 40, 3);
  assert.equal(layer.cells.has(`${periodX - 1},40,3`), false); assert.equal(layer.materials.size, 0);
  assert.equal(layer.get(-1, 40, 3), null); assert.equal(layer.get(5, 0, 6), 0x445566);
});


test('disassembly rejects collisions and height violations before writing and rolls back a rejected write', t => {
  const scene = new THREE.Scene();
  const world = new World(scene);
  const manager = new ContraptionManager(scene, world, null, null);
  for (const x of [3, 4]) world.setBlock(x, 180, 3, BlockTypes.COLOR_BLOCK, false, 0x48dbfb);
  manager.setCornerA({ x: 3, y: 180, z: 3 });
  manager.setCornerB({ x: 4, y: 180, z: 3 });
  const entity = manager.assembleSelection()!;
  const retained = () => {
    assert.equal(manager.disassembleContraption(entity), false);
    assert.equal(world.getBlock(3, 180, 3), BlockTypes.AIR);
    assert.ok(manager.contraptions.includes(entity));
    assert.equal(entity.blocks.length, 2);
  };
  world.setMicroBlock(32, 1440, 24, 0);
  retained();
  assert.equal(world.getMicroBlock(32, 1440, 24)?.color, 0);
  world.removeMicroBlock(32, 1440, 24);
  world.setBlock(4, 180, 3, BlockTypes.COLOR_BLOCK, false, 0x123456);
  retained();
  assert.equal(world.getBlockColor(4, 180, 3), 0x123456);
  world.setBlock(4, 180, 3, BlockTypes.AIR);
  entity.position.y += 300;
  entity.updateTransform();
  retained();
  entity.position.y -= 300;
  entity.updateTransform();
  const set = world.setBlock.bind(world);
  let writes = 0;
  t.mock.method(world, 'setBlock', (...args: Parameters<World['setBlock']>) => {
    if (args[3] !== BlockTypes.AIR && ++writes === 2) return false;
    return set(...args);
  });
  retained();
  assert.equal(writes, 2);
  assert.equal(world.getBlock(4, 180, 3), BlockTypes.AIR);
  assert.equal(manager.disassembleContraption(entity), true);
});
