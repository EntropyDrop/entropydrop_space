import { worldStub } from './fixtures.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { BlockTypes } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import { World } from '@entropydrop/space-engine/voxel/World.ts';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import {
  BULK_EDIT_MAX_OPERATIONS_PER_FRAME,
  BULK_EDIT_THRESHOLD,
  PlayerController,
  SpecialTool
} from '../src/engine/controls/PlayerController.ts';

function makeController(manager: any, world: any = {}) {
  const controller: any = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.SELECTOR;
  controller.selectedSubtree = null;
  controller.selectedBlockSelection = null;
  controller.selectorLevel = null;
  controller.selectorRange = null;
  controller.selectorMicroMode = false;
  controller.bulkEditJob = null;
  controller.contraptions = manager;
  controller.world = world;
  controller.inventories = null;
  controller.selectedInventoryIndex = 0;
  controller.sound = {
    playBlockPlace() {},
    playAssemblyClack() {},
    playSteamHiss() {}
  };
  controller.particles = { emitSteamPuff() {} };
  controller.keys = {};
  controller.hoveredContraption = null;
  const toasts: string[] = [];
  const editors: Contraption[] = [];
  const progress: any[] = [];
  controller.ui = {
    showToast: (message: string) => toasts.push(message),
    openCodeEditor: (entity: Contraption) => editors.push(entity),
    setBulkEditProgress: (value: unknown) => progress.push(value),
    renderInventoryBar() {},
    selectTool() {},
    renderComponentTree() {},
    renderCodeTabs() {},
    updateInspectorProperties() {}
  };
  controller.inventoryCategory();
  controller.__toasts = toasts;
  controller.__editors = editors;
  controller.__progress = progress;
  manager.selectionHost = controller;
  return controller;
}

function clearRegion(world: any, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number) {
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) world.setBlock(x, y, z, BlockTypes.AIR, false);
    }
  }
}

function entityBlocks(total: number) {
  return Array.from({ length: total }, (_, index) => ({
    localX: index % 10,
    localY: Math.floor(index / 10) % 10,
    localZ: Math.floor(index / 100),
    size: 1,
    block: BlockTypes.COLOR_BLOCK,
    color: 0x123456,
    entityId: 'root'
  }));
}

test('large world block-set copy uses BulkEditJob and remains read-only', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null);
  const controller = makeController(manager, world);
  clearRegion(world, 20, 80, 20, 27, 87, 24);
  world.setBlock(20, 80, 20, BlockTypes.COLOR_BLOCK, false, 0xff0000);
  world.setBlock(27, 87, 24, BlockTypes.COLOR_BLOCK, false, 0x00ff00);
  manager.setCornerA({ x: 20, y: 80, z: 20 });
  manager.setCornerB({ x: 27, y: 87, z: 24 });
  assert.ok(manager.getSelectionBlockCount() > BULK_EDIT_THRESHOLD);

  assert.equal(controller.copySelectionAsBlockSet(), true);
  assert.equal(controller.inventories.blockset.items.filter(Boolean).length, 0, 'copy starts on the next frame');
  controller.processBulkEditFrame(128, Infinity);
  assert.ok(controller.bulkEditJob, 'the scan is sliced across frames');
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  const slot = controller.inventories.blockset.items.find(Boolean);
  assert.equal(slot.blockCount, 2);
  assert.equal(world.getBlock(20, 80, 20), BlockTypes.COLOR_BLOCK);
  assert.equal(world.getBlock(27, 87, 24), BlockTypes.COLOR_BLOCK);
  assert.equal(controller.__progress.at(-1).phase, 'complete');
});

test('large entity Hammer placement prepares blocks in BulkEditJob before atomic registration', () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const controller = makeController(manager);
  const total = BULK_EDIT_THRESHOLD + 44;
  const slot = {
    rootComponentId: 'root',
    blockCount: total,
    blocks: entityBlocks(total)
  };
  controller.activeTool = SpecialTool.HAMMER;
  controller.setActiveInventoryCategory('entity');
  controller.inventories.entity.items[0] = slot;
  controller.inventories.entity.selected = 0;
  controller.getInventoryPlacementPose = () => ({ position: new THREE.Vector3(30, 40, 30) });

  assert.equal(controller.pasteInventorySlot(), true);
  assert.equal(manager.contraptions.length, 0, 'no partial entity is registered');
  controller.processBulkEditFrame(128, Infinity);
  assert.equal(manager.contraptions.length, 0);
  assert.equal(controller.activeTool, SpecialTool.HAMMER);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  assert.equal(manager.contraptions.length, 1);
  assert.equal(controller.activeTool, SpecialTool.WRENCH);
  assert.equal(manager.contraptions[0].blocks.length, total);
  assert.equal(controller.__progress.at(-1).phase, 'complete');
});

test('large Hammer component installation prepares blocks before one atomic tree merge', () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null) as any;
  const target = manager.buildFromSlot({
    name: 'Target',
    rootComponentId: 'root',
    blockCount: 1,
    blocks: entityBlocks(1),
    childEntities: [],
    scripts: [],
    enabled: [],
    constraints: []
  }, new THREE.Vector3(), null, false);
  target.stopAllNodeScripts();
  const controller = makeController(manager);
  const total = BULK_EDIT_THRESHOLD + 44;
  const slot = {
    name: 'Cargo',
    kind: 'entity',
    rootComponentId: 'root',
    blockCount: total,
    blocks: entityBlocks(total),
    childEntities: [],
    scripts: [],
    enabled: [],
    constraints: []
  };
  controller.activeTool = SpecialTool.HAMMER;
  controller.setActiveInventoryCategory('entity');
  controller.inventories.entity.items[0] = slot;
  controller.inventories.entity.selected = 0;
  controller.getInventoryPlacementPose = () => ({
    position: new THREE.Vector3(12, 0, 0),
    targetContraption: target,
    targetNodeId: 'root'
  });

  assert.equal(controller.pasteInventorySlot(true), true);
  assert.equal(manager.contraptions.length, 1);
  assert.equal(target.blocks.length, 1, 'the target is unchanged while preparation is incomplete');
  controller.processBulkEditFrame(128, Infinity);
  assert.equal(target.blocks.length, 1);
  assert.equal(controller.activeTool, SpecialTool.HAMMER);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  assert.equal(manager.contraptions.length, 1);
  assert.equal(controller.activeTool, SpecialTool.WRENCH);
  assert.equal(target.blocks.length, total + 1);
  assert.ok(target.getEntityNode('root_2'));
  assert.equal(target.getComponentName('root_2'), 'Cargo');
  assert.equal(controller.__progress.at(-1).phase, 'complete');
});

test('large world assembly extracts through BulkEditJob and commits one complete entity', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null);
  const controller = makeController(manager, world);
  clearRegion(world, 20, 80, 20, 27, 87, 24);
  world.setBlock(20, 80, 20, BlockTypes.COLOR_BLOCK, false, 0xff0000);
  world.setBlock(27, 87, 24, BlockTypes.COLOR_BLOCK, false, 0x00ff00);
  manager.setCornerA({ x: 20, y: 80, z: 20 });
  manager.setCornerB({ x: 27, y: 87, z: 24 });

  assert.equal(controller.assembleSelection(), true);
  assert.equal(manager.contraptions.length, 0);
  controller.processBulkEditFrame(128, Infinity);
  assert.equal(manager.contraptions.length, 0, 'entity registration waits for all extraction slices');
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  assert.equal(manager.contraptions.length, 1);
  assert.equal(manager.contraptions[0].blocks.length, 2);
  assert.equal(manager.contraptions[0].bodyType, 'dynamic');
  assert.equal(manager.contraptions[0].useGravity, true);
  assert.equal(manager.contraptions[0].scriptStatus, 'stopped');
  assert.equal(manager.contraptions[0].isPhysicsSimulationEnabled(), true);
  assert.equal(manager.contraptions[0].canEditInternalSelection(), true);
  assert.match(controller.__toasts.at(-1), /2 blocks assembled.*press C/,
    'successful assembly must not be replaced by a missing programming target error');
  assert.deepEqual(controller.__editors, [], 'assembly leaves the player in the world');
  assert.equal(world.getBlock(20, 80, 20), BlockTypes.AIR);
  assert.equal(world.getBlock(27, 87, 24), BlockTypes.AIR);
  assert.equal(controller.__progress.at(-1).phase, 'complete');

  world.setBlock(20, 80, 20, BlockTypes.COLOR_BLOCK, false, 0xff0000);
  world.setBlock(27, 87, 24, BlockTypes.COLOR_BLOCK, false, 0x00ff00);
  manager.setCornerA({ x: 20, y: 80, z: 20 });
  manager.setCornerB({ x: 27, y: 87, z: 24 });
  assert.equal(controller.assembleSelectionKinematic(), true);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);
  assert.equal(manager.contraptions.length, 2);
  assert.equal(manager.contraptions[1].bodyType, 'kinematic');
  assert.equal(manager.contraptions[1].useGravity, false);
});

test('large world assembly carries the decorations of the extracted voxels', () => {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null);
  const controller = makeController(manager, world);
  clearRegion(world, 20, 80, 20, 27, 87, 24);
  world.setBlock(20, 80, 20, BlockTypes.COLOR_BLOCK, false, 0xff0000);
  world.setBlock(27, 87, 24, BlockTypes.COLOR_BLOCK, false, 0x00ff00);
  world.setTerrainDecoration({ id: 'd_eave', x: 20, y: 80, z: 20, color: 7, position: [0.5, 0, 0] });
  manager.setCornerA({ x: 20, y: 80, z: 20 });
  manager.setCornerB({ x: 27, y: 87, z: 24 });

  assert.equal(controller.assembleSelection(), true);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  const entity = manager.contraptions[0] as any;
  const [eave] = entity.getComponentDecorations(entity.rootComponentId);
  assert.equal(eave.id, 'd_eave');
  const center = entity.entityLocalToWorld(entity.rootComponentId, new THREE.Vector3().fromArray(eave.position));
  assert.ok(center.distanceTo(new THREE.Vector3(21, 80.5, 20.5)) < 1e-6);
  assert.equal(world.terrainDecorations.size, 0);
  assert.match(controller.__toasts.at(-1), /2 blocks assembled.*1 decoration\(s\) carried over/);
});

test('large entity block selection creates its child through BulkEditJob', () => {
  const scene = new THREE.Scene();
  const total = BULK_EDIT_THRESHOLD + 44;
  const contraption = new Contraption(1, entityBlocks(total + 10), new THREE.Vector3(), scene);
  contraption.stopAllNodeScripts();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  manager.registerContraption(contraption);
  const controller = makeController(manager);
  controller.selectedBlockSelection = {
    contraption,
    nodeId: 'root',
    blocks: contraption.blocks.slice(0, total),
    confirmedRange: { pointA: { x: 0, y: 0, z: 0 }, pointB: { x: total, y: 0, z: 0 } }
  };

  assert.equal(controller.createChildFromSelectedBlocks(), true);
  assert.equal(contraption.childDefinitions.size, 0, 'hierarchy is unchanged until preparation finishes');
  controller.processBulkEditFrame(128, Infinity);
  assert.equal(contraption.childDefinitions.size, 0);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);

  assert.equal(contraption.childDefinitions.size, 1);
  const childId = [...contraption.childDefinitions.keys()][0];
  assert.equal(contraption.blocks.filter(block => block.entityId === childId).length, total);
  assert.equal(controller.__progress.at(-1).phase, 'complete');
});

test('processBulkEditFrame default batch size is 1024 operations per frame', () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const controller = makeController(manager);
  const total = 2000;
  const slot = {
    rootComponentId: 'root',
    blockCount: total,
    blocks: entityBlocks(total)
  };
  controller.activeTool = SpecialTool.HAMMER;
  controller.setActiveInventoryCategory('entity');
  controller.inventories.entity.items[0] = slot;
  controller.inventories.entity.selected = 0;
  controller.getInventoryPlacementPose = () => ({ position: new THREE.Vector3(30, 40, 30) });

  assert.equal(BULK_EDIT_MAX_OPERATIONS_PER_FRAME, 1024);
  assert.equal(controller.pasteInventorySlot(), true);
  assert.ok(controller.bulkEditJob);
  // Default call with no maxOperations argument uses BULK_EDIT_MAX_OPERATIONS_PER_FRAME (1024)
  controller.processBulkEditFrame(undefined, Infinity);
  assert.equal(controller.bulkEditJob.processed, 1024);
  controller.processBulkEditFrame(undefined, Infinity);
  assert.equal(controller.bulkEditJob, null, 'finished processing in 2 frames (1024 + 976)');
  assert.equal(manager.contraptions.length, 1);
  assert.equal(manager.contraptions[0].blocks.length, total);
});

for (const depth of [4, 5]) {
  test('review: standard and micro materials survive assembly of ' + (64 * depth) + ' cells', () => {
    const scene = new THREE.Scene();
    const world = new World(scene);
    const manager = new ContraptionManager(scene, world, null, null);
    const controller = makeController(manager, world);
    clearRegion(world, 20, 180, 20, 27, 187, 24);
    world.setBlock(20, 180, 20, BlockTypes.COLOR_BLOCK, false, 0x124356, 209);
    world.setMicroBlock(169, 1440, 160, 0x456789, null, 201);
    world.setBlock(27, 187, 23, BlockTypes.COLOR_BLOCK, false, 0xffffff, 61);
    manager.setCornerA({ x: 20, y: 180, z: 20 });
    manager.setCornerB({ x: 27, y: 187, z: 19 + depth });
    assert.equal(manager.getSelectionBlockCount(), 64 * depth);
    controller.assembleSelection();
    while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);
    const blocks = manager.contraptions[0].blocks;
    assert.equal(blocks.length, 3);
    assert.deepEqual([0x124356, 0x456789, 0xffffff].map(c => blocks.find(b => b.color === c)?.materialId),
      [209, 201, 61]);
  });
}

test('review: reloading halfway through assembly keeps the uncommitted selection', async () => {
  const { createMemorySpaceStorage } = await import('../src/engine/storage/BrowserStorage.ts');
  const storage = createMemorySpaceStorage(), worldId = 'offline-case';
  const scene = new THREE.Scene();
  const world = new World(scene, 1337, { worldId, storage });
  const manager = new ContraptionManager(scene, world, null, null, storage);
  manager.setWorldId(worldId);
  const controller = makeController(manager, world);
  clearRegion(world, 20, 180, 20, 27, 187, 24);
  world.setBlock(20, 180, 20, BlockTypes.COLOR_BLOCK, false, 123);
  world.setBlock(27, 187, 23, BlockTypes.COLOR_BLOCK, false, 456);
  world.flushPersistedEdits();
  manager.setCornerA({ x: 20, y: 180, z: 20 });
  manager.setCornerB({ x: 27, y: 187, z: 24 });
  controller.assembleSelection();
  controller.processBulkEditFrame(128, Infinity);
  assert.ok(controller.bulkEditJob);
  world.flushPersistedEdits();
  manager.saveEntitiesToStorage();
  const restored = new World(new THREE.Scene(), 1337, { worldId, storage });
  restored.getOrCreateChunk(1, 1);
  assert.deepEqual([restored.getBlock(20, 180, 20), restored.getBlock(27, 187, 23)], [1, 1]);
});

test('assembly abort restores a subdivided parent with its material and terrain decoration', async () => {
  const { createMemorySpaceStorage } = await import('../src/engine/storage/BrowserStorage.ts');
  const storage = createMemorySpaceStorage(), worldId = 'offline-assembly';
  const scene = new THREE.Scene();
  const world = new World(scene, 1337, { worldId, storage });
  const manager = new ContraptionManager(scene, world, null, null, storage);
  manager.setWorldId(worldId);
  const controller = makeController(manager, world);
  world.setBlock(20, 180, 20, BlockTypes.COLOR_BLOCK, false, 0x123456, 209);
  world.setTerrainDecoration({ x: 20, y: 180, z: 20, id: 'lamp', color: 1 });
  world.flushPersistedEdits();
  manager.setCornerA({ x: 20, y: 180, z: 20 }, { micro: true });
  manager.setCornerB({ x: 20.875, y: 180.875, z: 20.625 }, { micro: true });
  const commit = storage.commit;
  storage.commit = async () => { throw new Error('Quota'); };
  controller.assembleSelection();
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);
  assert.equal(manager.contraptions[0].blocks[0].materialId, 209);
  assert.equal(manager.contraptions[0].getDecorationCount(), 1);
  assert.equal(world.setBlock(20, 180, 20, BlockTypes.COLOR_BLOCK, false, 777), false);
  assert.equal(world.removeMicroBlock(160, 1440, 167), false);
  assert.equal(world.setMicroBlock(160, 1440, 160, 777), false);
  assert.equal(world.setBlock(21, 180, 20, BlockTypes.COLOR_BLOCK, false, 777), true);
  assert.equal(await manager.pendingWorldCommit, false);
  assert.equal(world.getBlockColor(21, 180, 20), 777);
  storage.commit = commit;
  assert.equal(manager.contraptions.length, 0);
  assert.equal(world.getBlockMaterial(20, 180, 20), 209);
  assert.equal(world.getBlockColor(20, 180, 20), 0x123456);
  assert.equal(world.terrainDecorations.atAnchor(20, 180, 20)[0].id, 'lamp');
  assert.equal(world.getMicroBlock(160, 1440, 160), null);
});

test('a changed source cancels a sliced assembly without clearing any other cells', () => {
  const scene = new THREE.Scene(), world = new World(scene);
  const manager = new ContraptionManager(scene, world, null, null);
  const controller = makeController(manager, world);
  for (const x of [20, 27]) world.setBlock(x, 180, 20, BlockTypes.COLOR_BLOCK, false, 123);
  manager.setCornerA({ x: 20, y: 180, z: 20 });
  manager.setCornerB({ x: 27, y: 187, z: 24 });
  controller.assembleSelection();
  controller.processBulkEditFrame(128, Infinity);
  world.setBlock(20, 180, 20, BlockTypes.COLOR_BLOCK, false, 999);
  while (controller.bulkEditJob) controller.processBulkEditFrame(128, Infinity);
  assert.equal(manager.contraptions.length, 0);
  assert.equal(world.getBlockColor(20, 180, 20), 999);
  assert.equal(world.getBlockColor(27, 180, 20), 123);
  assert.equal(controller.__progress.at(-1).phase, 'failed');
});

for (const reject of [true, false]) {
  test('online assembly holds terrain out of the outbox through ' + (reject ? 'rollback' : 'commit'), async () => {
    const scene = new THREE.Scene();
    const world = new World(scene, 1337, { worldId: 'remote-test', storage: null, remote: {
      chunks: [{ chunk_x: 0, chunk_z: 0, revision: 7, standard: [[3, 180, 4, 1, 100, 209]], micro: [] }],
      sendBatch: async () => { throw new Error('Unexpected terrain batch'); },
    } });
    world.getOrCreateChunk(0, 0);
    const manager = new ContraptionManager(scene, world, null, null);
    let calls = 0;
    manager.setRemoteEntityPersistence({
      async assemble(record, terrain) {
        calls++;
        assert.ok(record.publicId);
        assert.deepEqual(terrain.chunks, [{ chunk_x: 0, chunk_z: 0, revision: 7 }]);
        assert.equal(terrain.batches[0].mutations[0].kind, 'set_standard');
        if (reject) throw new Error('Rejected');
      },
    });
    manager.setCornerA({ x: 3, y: 180, z: 4 });
    manager.setCornerB({ x: 3, y: 180, z: 4 });
    assert.ok(manager.assembleSelection());
    assert.equal(world.setBlock(3, 180, 4, BlockTypes.COLOR_BLOCK, false, 111), false);
    assert.equal(await manager.pendingWorldCommit, !reject);
    assert.equal(calls, 1);
    assert.equal(world.editPersistence!.getSyncStatus().pendingMutations, 0);
    assert.equal(world.getBlockMaterial(3, 180, 4), reject ? 209 : 0);
    assert.equal(manager.contraptions.length, reject ? 0 : 1);
  });
}

for (const count of [255, 256, 257]) {
  test('sparse selection preserves materials, part labels and decorations after reload at ' + count + ' cells', async () => {
    const { createMemorySpaceStorage } = await import('../src/engine/storage/BrowserStorage.ts');
    const storage = createMemorySpaceStorage(), worldId = 'sparse-roundtrip';
    const setup = () => {
      const scene = new THREE.Scene();
      const world = new World(scene, 1337, { worldId, storage });
      const manager = new ContraptionManager(scene, world, null, null, storage);
      manager.setWorldId(worldId);
      return { world, manager };
    };
    const { world, manager } = setup();
    const controller = makeController(manager, world);
    const cells = Array.from({ length: count }, (_, i) => ({ x: 2 + i % 17, y: 180, z: 2 + Math.floor(i / 17) }));
    world.setBlock(2, 180, 2, BlockTypes.COLOR_BLOCK, false, 0x123456, 209);
    world.setTerrainDecoration({ x: 2, y: 180, z: 2, id: 'lamp', color: 3 });
    world.setMicroBlock(25, 1440, 16, 0x654321, 'trim', 201);
    assert.equal(manager.setConnectedSelection(cells), true);
    manager.selectionBoxConfirmed = true;
    controller.assembleSelection();
    assert.equal(!!controller.bulkEditJob, count > 256);
    while (controller.bulkEditJob) controller.processBulkEditFrame(64, Infinity);
    assert.equal(manager.contraptions[0].blocks.length, 2);
    const next = setup();
    next.world.getOrCreateChunk(0, 0);
    assert.equal(next.manager.loadEntitiesFromStorage(), 1);
    assert.equal(await next.manager.disassembleContraption(next.manager.contraptions[0]), true);
    assert.equal(next.world.getBlockMaterial(2, 180, 2), 209);
    assert.equal(next.world.terrainDecorations.atAnchor(2, 180, 2)[0].color, 3);
    assert.equal(next.world.getMicroBlock(25, 1440, 16)?.materialId, 201);
    assert.equal(next.world.getMicroBlockPart(25, 1440, 16), 'trim');
  });
}
