/**
 * Build, compile, validate, and headlessly simulate all six Skyweave construction
 * drone Market items (dev-only output to .local/skyweave-drones/out/).
 */

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as THREE from 'three';
import { World } from '../../engine/src/voxel/World.ts';
import { ContraptionManager } from '../../engine/src/contraption/ContraptionManager.ts';
import { loadRapierPhysics } from '../../engine/src/rapier/loadRapierPhysics.ts';
import { MICRO_DIVISIONS, MICRO_SIZE } from '../../engine/src/voxel/MicroGrid.ts';
import { compileEntityScript } from '../../engine/src/scripting/AssemblyScriptCompiler.ts';
import { preloadAssemblyScriptRuntime } from '../../engine/src/scripting/AssemblyScriptRuntimeService.ts';
import {
  decodeInventoryResource,
  encodeInventoryResource,
  portableEntityToRuntime,
  wrapLegacyInventoryResource,
} from '../../engine/src/storage/InventoryProtobuf.ts';
import { parseInventoryImport } from '../../client/src/engine/inventory/InventoryImport.ts';

import {
  buildSkyweaveDroneEntity,
  SKYWEAVE_DRONE_SPECS,
  type SkyweaveDroneRoleId,
} from './models.ts';
import { buildSkyweaveControllerAS } from './controllers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const OUT_DIR = resolve(REPO_ROOT, '.local/skyweave-drones/out');

function verifyPatrolBijection(chunksX = 1024, chunksZ = 128) {
  const total = chunksX * chunksZ;
  const halfZ = chunksZ >> 1;
  const halfX = chunksX >> 1;
  const maxRing = Math.min(halfX - 1, halfZ - 1);
  const sqSide = maxRing * 2 + 1;
  const sqTotal = sqSide * sqSide;
  const seen = new Set<string>();

  for (let idx = 0; idx < total; idx++) {
    let dcx = 0;
    let dcz = 0;
    if (idx === 0) {
      dcx = 0;
      dcz = 0;
    } else if (idx < sqTotal) {
      const r = Math.floor((Math.sqrt(idx) + 1.0) * 0.5);
      const prevEnd = (2 * r - 1) * (2 * r - 1);
      const off = idx - prevEnd;
      const seg = 2 * r;
      if (off < seg) {
        dcx = -r + off;
        dcz = -r;
      } else if (off < seg * 2) {
        dcx = r;
        dcz = -r + (off - seg);
      } else if (off < seg * 3) {
        dcx = r - (off - seg * 2);
        dcz = r;
      } else {
        dcx = -r;
        dcz = r - (off - seg * 3);
      }
    } else if (idx < sqTotal + sqSide) {
      dcx = -maxRing + (idx - sqTotal);
      dcz = -halfZ;
    } else {
      const rem = idx - (sqTotal + sqSide);
      const colIdx = Math.floor(rem / chunksZ);
      const rowInCol = rem - colIdx * chunksZ;
      dcz = (colIdx & 1) === 0 ? (-halfZ + rowInCol) : (halfZ - 1 - rowInCol);
      const pair = colIdx >> 1;
      const xStep = maxRing + 1 + pair;
      dcx = xStep < halfX ? ((colIdx & 1) === 0 ? xStep : -xStep) : -halfX;
    }
    const wcx = ((dcx % chunksX) + chunksX) % chunksX;
    const wcz = ((dcz % chunksZ) + chunksZ) % chunksZ;
    const k = `${wcx},${wcz}`;
    assert.ok(!seen.has(k), `Duplicate patrol chunk at idx=${idx}: (${dcx},${dcz}) -> ${k}`);
    seen.add(k);
  }
  assert.equal(seen.size, total, `Expected ${total} unique patrol chunks, got ${seen.size}`);
  console.log(`[ok] Patrol spiral bijection verified: ${seen.size} unique chunks (${chunksX}x${chunksZ}).`);
}

function assertLiveDevMaterialIds(node: any, role: string) {
  for (const b of node.blocks || []) {
    const m = b.materialId ?? 0;
    assert.ok(
      Number.isInteger(m) && m >= 0 && m <= 101,
      `${role}/${node.id}: materialId ${m} outside live-dev range 0..101`,
    );
  }
  for (const ch of node.children || []) assertLiveDevMaterialIds(ch, role);
}

async function compileAllScriptsInTree(node: any, role: string) {
  let scriptCount = 0;
  if (node.script) {
    const compiled = await compileEntityScript(node.script);
    assert.ok(compiled instanceof WebAssembly.Module, `${role}/${node.id}: compileEntityScript did not return WebAssembly.Module`);
    scriptCount += 1;
  }
  for (const ch of node.children || []) {
    const sub = await compileAllScriptsInTree(ch, role);
    scriptCount += sub.scriptCount;
  }
  return { scriptCount };
}

function makeSpawnPoint(role: SkyweaveDroneRoleId): [number, number, number] {
  switch (role) {
    case 'terrain':
      return [24, 36, 24];
    case 'road':
      // Avenue intersection sits at (64, 64)
      return [64, 34, 64];
    case 'viaduct':
      // Expressway interchange sits at (0, 0) / (512, 0)
      return [512, 48, 8];
    case 'skytube':
      // Sky-tube 0 crosses x=160 near z = 0.25*160 + 220 + sin(2pi*160/2048)*44 ~= 281 (also hits x%80==0 pylon!)
      return [160, 88, 281];
    case 'building':
      // Verified Eco-Tower lot inside chunk [21, 17]
      return [344, 48, 280];
    case 'ecology':
      return [340, 40, 340];
  }
}

async function simulateDrone(
  role: SkyweaveDroneRoleId,
  portableEntity: any,
  spawn: [number, number, number],
  steps: number,
  extraTest?: (world: World, contraption: any, manager: ContraptionManager) => void,
) {
  const scene = new THREE.Scene();
  // Create a clean flat-void-like world (seed 42, headless=true) with minimal empty chunks around spawn
  const world = new World(scene, 42, null, 1, true);
  world.useLiveMicroCollision();
  const manager = new ContraptionManager(scene, world, null, null);
  manager.setWorldIdentity({ id: 'skyweave-drone-test', slug: 'skyweave-test', name: 'Skyweave Test' });
  manager.syncContraptionsToLoadedChunks = () => {};

  const physics = await loadRapierPhysics(world);
  manager.setPhysics(physics);

  // Pre-load 5x5 chunks around spawn as clean air so we can accurately measure robot construction
  const scx = Math.floor(spawn[0] / 16);
  const scz = Math.floor(spawn[2] / 16);
  for (let dcx = -2; dcx <= 2; dcx++) {
    for (let dcz = -2; dcz <= 2; dcz++) {
      const ch = world.getOrCreateChunk(scx + dcx, scz + dcz);
      ch.blocks.fill(0);
      world.microVoxels.clearChunk(((scx + dcx) % 1024 + 1024) % 1024, ((scz + dcz) % 128 + 128) % 128);
    }
  }

  // Place an unrelated marker block high in air above spawn to verify NEVER overwriting with air
  const markerX = scx * 16;
  const markerY = 220;
  const markerZ = scz * 16;
  const MARKER_COLOR = 0xff00ff;
  world.setBlock(markerX, markerY, markerZ, 1, false, MARKER_COLOR, 0);

  // Also pre-place a damaged wrong-color block at terrain level (y=5) for terrain drone repair check,
  // and a micro-voxel obstruction at (markerX+1, 5, markerZ) for micro->solid replacement test.
  if (role === 'terrain') {
    world.setBlock(markerX, 5, markerZ, 1, false, 0x123456, 0);
    world.setMicroBlock((markerX + 1) * 8 + 3, 5 * 8 + 3, markerZ * 8 + 3, 0x654321, null, 0);
  }

  const slot = portableEntityToRuntime(portableEntity);
  slot.blocks = slot.blocks.map((b: any) => ({
    ...b,
    localX: b.dx + (b.mx ?? 0) / MICRO_DIVISIONS,
    localY: b.dy + (b.my ?? 0) / MICRO_DIVISIONS,
    localZ: b.dz + (b.mz ?? 0) / MICRO_DIVISIONS,
    size: b.mx == null ? 1 : MICRO_SIZE,
  }));

  const origin = new THREE.Vector3(spawn[0], spawn[1], spawn[2]);
  const c = manager.buildFromSlot(slot, origin, null, false);
  assert.ok(c, `${role}: failed to build contraption from slot`);
  c.publicId = `test-drone-${role}`;
  await c.scriptRuntimeClient.ready();
  c.physicsSimulationEnabled = true;
  c.scriptStatus = 'running';

  let stdWritten = 0;
  let microWritten = 0;
  let tickMutations = 0;
  let editTicks = 0;
  let maxWritesInTick = 0;
  const materialsSeen = new Set<number>();

  world.editPersistence = {
    recordStandard: (_x: number, _y: number, _z: number, block: number, _color: number, mat = 0) => {
      tickMutations++;
      if (block !== 0) {
        stdWritten++;
        materialsSeen.add(mat);
      }
    },
    recordMicro: (_mx: number, _my: number, _mz: number, _color: number, _part: string | null, mat = 0) => {
      tickMutations++;
      microWritten++;
      materialsSeen.add(mat);
    },
    removeMicro: () => { tickMutations++; },
    removeMicroStandardCell: () => { tickMutations++; },
    canAcceptLocalMutation: () => true,
  } as any;

  let sumMs = 0;
  let maxMs = 0;
  for (let i = 0; i < steps; i++) {
    tickMutations = 0;
    const t0 = performance.now();
    manager.update(0.05, null);
    const elapsed = performance.now() - t0;
    sumMs += elapsed;
    if (elapsed > maxMs) maxMs = elapsed;
    if (tickMutations > 0) {
      editTicks++;
      if (tickMutations > maxWritesInTick) maxWritesInTick = tickMutations;
    }
    assert.equal(
      c.scriptStatus,
      'running',
      `${role}: script stopped/errored at tick ${i}: status=${c.scriptStatus} err=${c.scriptError || JSON.stringify(c.scriptLogs?.slice(-5))}`,
    );
    assert.equal(c.scriptError, null, `${role}: scriptError at tick ${i}: ${c.scriptError}`);
  }

  // Assert air-preservation invariant: high-altitude marker block is STILL untouched!
  assert.equal(
    world.getBlock(markerX, markerY, markerZ),
    1,
    `${role}: marker block in blueprint AIR was erased!`,
  );
  assert.equal(
    world.getBlockColor(markerX, markerY, markerZ),
    MARKER_COLOR,
    `${role}: marker block color in blueprint AIR was modified!`,
  );

  // Role-specific assertions
  if (role === 'terrain') {
    assert.notEqual(
      world.getBlockColor(markerX, 5, markerZ),
      0x123456,
      'terrain: failed to overwrite damaged wrong-color block at y=5',
    );
    assert.equal(
      world.getBlock(markerX + 1, 5, markerZ),
      1,
      'terrain: failed to replace obstructing micro-voxel with 1m strata block at y=5',
    );
  }

  if (extraTest) extraTest(world, c, manager);

  const rootState = c.getComponentState('root') || {};
  const totalWrites = Number(rootState.totalWrites || 0);
  const status = String(rootState.status || '');
  const endPos = [
    +c.position.x.toFixed(2),
    +c.position.y.toFixed(2),
    +c.position.z.toFixed(2),
  ];

  // Verify rendered-voxel aim raycast still hits clickable control buttons even with collisionEnabled=false
  const workBtnHit = c.raycastCollisionCells(
    c.position.clone().add(new THREE.Vector3(-0.18, 2.5, 0.32)),
    new THREE.Vector3(0, -1, 0),
    6,
  );
  assert.ok(workBtnHit, `${role}: raycastCollisionCells failed to pick rendered hull/buttons`);

  // Test pause button + scope toggle click handling using canonical ScriptClickedBlock shape
  const makeClick = (eventId: string, nodeId: string) => ({
    eventId,
    entityId: c.publicId,
    playerId: 'test-player',
    nodeId,
    kind: 'micro',
    position: [0, 0, 0],
    point: [0, 0, 0],
    localPoint: [0, 0, 0],
    size: 0.125,
    decorationId: null,
  });
  assert.equal(c.enqueueClickedBlock(makeClick('ev-1', 'work_button')), true, `${role}: enqueue work_button failed`);
  manager.update(0.05, null);
  assert.equal(Boolean(c.getComponentState('root')?.paused), true, `${role}: work_button failed to pause`);
  assert.equal(c.enqueueClickedBlock(makeClick('ev-2', 'scope_button')), true, `${role}: enqueue scope_button failed`);
  manager.update(0.05, null);
  assert.equal(Boolean(c.getComponentState('root')?.hostingOnly), true, `${role}: scope_button failed to toggle hosting scope`);
  assert.equal(c.enqueueClickedBlock(makeClick('ev-3', 'work_button')), true, `${role}: enqueue work_button resume failed`);
  manager.update(0.05, null);
  assert.equal(Boolean(c.getComponentState('root')?.paused), false, `${role}: work_button failed to resume`);
  assert.notEqual(c.scriptStatus, 'error', `${role}: error after control clicks: ${c.scriptError}`);

  physics.dispose?.();

  return {
    stdWritten,
    microWritten,
    totalWrites,
    editTicks,
    maxWritesInTick,
    avgMs: +(sumMs / steps).toFixed(2),
    maxMs: +maxMs.toFixed(2),
    materialsSeen: [...materialsSeen].sort((a, b) => a - b),
    status,
    endPos,
  };
}

/**
 * Anti-freeze regression test reproducing Aether Archipelago (seed=42, terrainVersion=3)
 * with 5x5 real procedural chunks (~31k micro-voxels) around chunk (660, 95) and the exact
 * high-altitude floating-island spawn [10570.0625, 79.0625, 1531.0625].
 *
 * Previously, a 65m fabrication_beam decoration inflated Rapier frameBroadphaseBounds to
 * 262x297x267 m, causing a 5,430 ms terrain collider rebuild on tick 0 and 1-4 s/tick lockup.
 */
async function verifyAetherArchipelagoNoFreeze(
  role: SkyweaveDroneRoleId,
  portableEntity: any,
  steps = 25,
) {
  const scene = new THREE.Scene();
  const world = new World(scene, 42, null, 3, true);
  world.useLiveMicroCollision();
  const manager = new ContraptionManager(scene, world, null, null);
  manager.setWorldIdentity({
    id: '00000000-0000-4000-8000-000000000004',
    slug: 'aether-archipelago',
    name: 'Aether Archipelago',
  });
  manager.syncContraptionsToLoadedChunks = () => {};

  const physics: any = await loadRapierPhysics(world);
  manager.setPhysics(physics);

  const spawn: [number, number, number] = [10570.0625, 79.0625, 1531.0625];
  const scx = Math.floor(spawn[0] / 16);
  const scz = Math.floor(spawn[2] / 16);
  for (let dcx = -2; dcx <= 2; dcx++) {
    for (let dcz = -2; dcz <= 2; dcz++) {
      world.getOrCreateChunk(scx + dcx, scz + dcz);
    }
  }

  const slot = portableEntityToRuntime(portableEntity);
  slot.blocks = slot.blocks.map((b: any) => ({
    ...b,
    localX: b.dx + (b.mx ?? 0) / MICRO_DIVISIONS,
    localY: b.dy + (b.my ?? 0) / MICRO_DIVISIONS,
    localZ: b.dz + (b.mz ?? 0) / MICRO_DIVISIONS,
    size: b.mx == null ? 1 : MICRO_SIZE,
  }));

  const c = manager.buildFromSlot(slot, new THREE.Vector3(...spawn), null, false);
  assert.ok(c, `aether/${role}: failed to build contraption`);
  c.publicId = `aether-test-${role}`;
  await c.scriptRuntimeClient.ready();
  c.physicsSimulationEnabled = true;
  c.scriptStatus = 'running';

  let tick0Ms = 0;
  let steadySumMs = 0;
  let maxSteadyMs = 0;
  let maxExtent = 0;

  for (let i = 0; i < steps; i++) {
    const t0 = performance.now();
    manager.update(0.05, null);
    const dtMs = performance.now() - t0;
    assert.equal(c.scriptStatus, 'running', `aether/${role}: script stopped/errored at tick ${i}: ${c.scriptError}`);
    assert.equal(c.scriptError, null, `aether/${role}: scriptError at tick ${i}: ${c.scriptError}`);

    const bounds = physics.frameBroadphaseBounds(c, 0.05);
    const ext = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY, bounds.maxZ - bounds.minZ);
    if (ext > maxExtent) maxExtent = ext;

    if (i === 0) tick0Ms = dtMs;
    else {
      steadySumMs += dtMs;
      if (dtMs > maxSteadyMs) maxSteadyMs = dtMs;
    }
  }

  const steadyAvgMs = steadySumMs / Math.max(1, steps - 1);
  const decorRebuilds = Number(physics.counts?.decorationRebuilds ?? 0);
  const endY = +c.position.y.toFixed(2);
  const totalWrites = Number(c.getComponentState('root')?.totalWrites || 0);
  physics.dispose?.();

  assert.ok(maxExtent < 20, `aether/${role}: broadphase AABB blew up to ${maxExtent.toFixed(1)}m (limit 20m)`);
  assert.equal(decorRebuilds, 0, `aether/${role}: expected 0 decorationRebuilds, got ${decorRebuilds}`);
  assert.ok(steadyAvgMs < 25, `aether/${role}: steady tick avg ${steadyAvgMs.toFixed(2)}ms exceeded 25ms`);
  assert.ok(tick0Ms < 400, `aether/${role}: tick 0 warmup ${tick0Ms.toFixed(2)}ms exceeded 400ms`);

  return {
    tick0Ms: +tick0Ms.toFixed(2),
    steadyAvgMs: +steadyAvgMs.toFixed(2),
    maxSteadyMs: +maxSteadyMs.toFixed(2),
    maxExtent: +maxExtent.toFixed(2),
    decorRebuilds,
    endY,
    totalWrites,
  };
}

async function main() {
  verifyPatrolBijection();
  await preloadAssemblyScriptRuntime();
  await mkdir(OUT_DIR, { recursive: true });

  const manifest: any[] = [];

  for (const spec of SKYWEAVE_DRONE_SPECS) {
    const script = buildSkyweaveControllerAS(spec.id);
    const { entity, budget } = buildSkyweaveDroneEntity(spec.id, script);
    assertLiveDevMaterialIds(entity.root, spec.id);

    const compiled = await compileAllScriptsInTree(entity.root, spec.id);

    const item = wrapLegacyInventoryResource('entity', entity, `skyweave-drone-${spec.id}`);
    const bytes = encodeInventoryResource('item', item);
    const imported = parseInventoryImport(bytes, 'item');
    assert.ok(imported.ok, `${spec.id}: parseInventoryImport failed: ${imported.ok ? '' : imported.error}`);

    const decoded = decodeInventoryResource(bytes, 'item');
    assert.equal(decoded.portable.name, spec.marketName, `${spec.id}: market name mismatch`);
    const roundTrip = encodeInventoryResource('item', decoded.portable);
    assert.ok(Buffer.from(bytes).equals(Buffer.from(roundTrip)), `${spec.id}: non-canonical protobuf encoding`);
    assert.ok(bytes.byteLength < 8 * 1024 * 1024, `${spec.id}: exceeds 8 MiB Market limit`);

    const pbFile = `skyweave-drone-${spec.id}.pb`;
    await writeFile(resolve(OUT_DIR, pbFile), bytes);

    const spawn = makeSpawnPoint(spec.id);
    const simSteps = 65;
    const sim = await simulateDrone(spec.id, decoded.portable.entityList[0], spawn, simSteps);
    assert.ok(
      sim.stdWritten + sim.microWritten > 0,
      `${spec.id}: expected >0 world voxel writes during simulation, got 0 (status=${sim.status}, pos=${JSON.stringify(sim.endPos)})`,
    );
    // Burst-batching invariants: with BATCH_INTERVAL_TICKS=12 (0.6s), 65 ticks produce <=6 primary bursts
    // (+ at most 1 pendSet clearCell+set tick = <=7 edit ticks total, ~90% ticks zero writes), <=256/tick!
    assert.ok(
      sim.editTicks <= 7,
      `${spec.id}: expected burst-batched writes on <=7/${simSteps} ticks, got ${sim.editTicks} ticks`,
    );
    assert.ok(
      sim.maxWritesInTick <= 256,
      `${spec.id}: single-tick burst ${sim.maxWritesInTick} exceeded 256-mutation server batch limit`,
    );
    if (spec.id === 'road') {
      assert.ok(
        sim.maxWritesInTick >= 150,
        `road: expected packed >=150-mutation burst per batch tick, got ${sim.maxWritesInTick}`,
      );
    }

    const aether = await verifyAetherArchipelagoNoFreeze(
      spec.id,
      decoded.portable.entityList[0],
      spec.id === 'road' ? 35 : 20,
    );
    if (spec.id === 'road') {
      assert.ok(
        aether.endY < 70,
        `aether/road: expected unobstructed descent from y=79 through floating island, got endY=${aether.endY}`,
      );
      assert.ok(aether.totalWrites > 0, 'aether/road: expected active avenue construction on Aether Archipelago');
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const record = {
      id: spec.id,
      marketName: spec.marketName,
      file: pbFile,
      pbBytes: bytes.byteLength,
      sha256,
      blocks: budget.blocks,
      components: budget.components,
      scripts: budget.scripts,
      rootScriptBytes: Buffer.byteLength(script, 'utf8'),
      compiledScripts: compiled.scriptCount,
      hostingCompliant: budget.hostingCompliant,
      simulation: sim,
      aetherArchipelago: aether,
    };
    manifest.push(record);
    console.log(
      `[ok] ${spec.id.padEnd(9)} | ${spec.marketName.padEnd(40)} | ${String(budget.blocks).padStart(3)} blk | ${budget.components} cmp | ${(record.rootScriptBytes / 1024).toFixed(1)} KiB AS | bursts=${sim.editTicks}/${simSteps} (max=${sim.maxWritesInTick}) | avg=${sim.avgMs}ms | aether=${aether.steadyAvgMs}ms (t0=${aether.tick0Ms}ms aabb=${aether.maxExtent}m) | std=${sim.stdWritten} micro=${sim.microWritten}`,
    );
  }

  // Extra torus seam wrap test on Terrain drone across X=16384 / Z=2048 boundary
  const terrainScript = buildSkyweaveControllerAS('terrain');
  const { entity: terrainEntity } = buildSkyweaveDroneEntity('terrain', terrainScript);
  const seamSim = await simulateDrone('terrain', terrainEntity, [16382, 36, 2046], 70);
  assert.ok(seamSim.stdWritten > 0, 'Torus seam wrap test produced 0 writes');
  console.log(`[ok] Torus seam wrap test passed at (16382, 2046): std=${seamSim.stdWritten}, endPos=${JSON.stringify(seamSim.endPos)}`);

  await writeFile(
    resolve(OUT_DIR, 'manifest.json'),
    JSON.stringify({ builtAt: new Date().toISOString(), environment: 'development-only', drones: manifest }, null, 2) + '\n',
  );
  console.log(`[done] All ${manifest.length} Skyweave drones compiled, simulated, and packaged into ${OUT_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
