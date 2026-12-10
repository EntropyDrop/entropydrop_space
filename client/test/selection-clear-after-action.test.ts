import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import { BlockTypes } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import { World } from '@entropydrop/space-engine/voxel/World.ts';
import { PlayerController, SpecialTool } from '../src/engine/controls/PlayerController.ts';
import { SpaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';

function createFixture() {
  const scene = new THREE.Scene();
  const world = new World(scene) as any;
  const manager = new ContraptionManager(scene, world, null, null) as any;
  const store = new SpaceUiStore();
  const clearedGuides: string[] = [];

  const controller: any = Object.create(PlayerController.prototype);
  controller._activeTool = SpecialTool.SELECTOR;
  controller.world = world;
  controller.contraptions = manager;
  controller.selectedSubtree = null;
  controller.selectedBlockSelection = null;
  controller.selectorLevel = null;
  controller.selectorRange = null;
  controller.selectorShape = 'box';
  controller.selectorMicroMode = false;
  controller.selectedColor = 0x48dbfb;
  controller.selectedMaterialId = 0;
  controller.keys = {};
  controller.bulkEditJob = null;
  controller.physics = { isFlying: false, isSprinting: false };
  controller.sound = {
    playBlockPlace() {},
    playBlockBreak() {},
    playAssemblyClack() {},
    playSteamHiss() {},
    playWrenchClick() {},
  };
  controller.particles = { emitBlockBreak() {}, emitSteamPuff() {} };
  controller.sceneRenderer = {
    clearBoxSelectionPreview() { clearedGuides.push('box'); },
    clearFocusBlockGuide() { clearedGuides.push('focus'); },
    clearSelectionAxisGizmo() { clearedGuides.push('gizmo'); },
    clearBrushSelectionPreview() { clearedGuides.push('brush'); },
    updateSelectionHologram(bounds: unknown, connected: unknown, micro: unknown) {
      if (bounds === null && connected === null && micro === null) clearedGuides.push('hologram');
    },
    updateSelectionAxisGizmo() {},
  };
  controller.inventoryCategory();
  controller.ui = store;
  manager.selectionHost = controller;

  store.setController(controller);
  store.setContraptions(manager);
  controller._activeTool = SpecialTool.SELECTOR;

  const selectWorldBox = (micro = false) => {
    controller.selectorMicroMode = micro;
    if (micro) {
      manager.setCornerA({ x: 10 / 8, y: 80 / 8, z: 10 / 8 }, { micro: true });
      manager.setCornerB({ x: 11 / 8, y: 80 / 8, z: 11 / 8 }, { micro: true });
      controller.selectionShapeAnchor = {
        cornerA: { x: 10, y: 80, z: 10 },
        cornerB: { x: 11, y: 80, z: 11 },
        micro: true,
      };
    } else {
      manager.setCornerA({ x: 10, y: 50, z: 10 });
      manager.setCornerB({ x: 11, y: 50, z: 10 });
      controller.selectionShapeAnchor = {
        cornerA: { x: 10, y: 50, z: 10 },
        cornerB: { x: 11, y: 50, z: 10 },
        micro: false,
      };
    }
    store.updateToolPanelMode();
    assert.equal(controller.hasActiveSelection(), true);
    assert.equal(store.getSnapshot().selector.hasSelection, true);
    clearedGuides.length = 0;
  };

  const assertSelectionCleared = (label: string) => {
    assert.equal(controller.hasActiveSelection(), false, `${label}: controller should have no active selection`);
    assert.equal(manager.hasValidSelection(), false, `${label}: manager should have no valid selection`);
    assert.equal(controller.selectionShapeAnchor, null, `${label}: shape anchor should clear`);
    assert.equal(controller.selectedBlockSelection, null, `${label}: entity block selection should clear`);
    assert.equal(controller.selectedSubtree, null, `${label}: entity subtree selection should clear`);
    assert.equal(controller.selectorRange, null, `${label}: entity selector range should clear`);
    assert.equal(store.getSnapshot().selector.hasSelection, false, `${label}: UI selector state should update immediately`);
    assert.ok(clearedGuides.includes('gizmo'), `${label}: axis gizmo should clear`);
    assert.ok(clearedGuides.includes('hologram'), `${label}: selection hologram should clear`);
  };

  return { scene, world, manager, store, controller, clearedGuides, selectWorldBox, assertSelectionCleared };
}

test('world selection actions clear selection, anchor, gizmo, and UI state after execution', () => {
  for (const micro of [false, true]) {
    const mode = micro ? 'micro' : 'standard';

    // Fill
    {
      const f = createFixture();
      f.selectWorldBox(micro);
      f.controller.fillSelectionBlocks(0x22cc88);
      f.assertSelectionCleared(`${mode} fill`);
    }

    // Paint
    {
      const f = createFixture();
      if (micro) f.world.setMicroBlock(10, 80, 10, 0xff0000);
      else f.world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff0000);
      f.selectWorldBox(micro);
      f.controller.paintSelectionBlocks(0x00ffaa);
      f.assertSelectionCleared(`${mode} paint`);
    }

    // Delete
    {
      const f = createFixture();
      if (micro) f.world.setMicroBlock(10, 80, 10, 0xff0000);
      else f.world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff0000);
      f.selectWorldBox(micro);
      f.controller.deleteSelectionBlocks();
      f.assertSelectionCleared(`${mode} delete`);
    }

    // Assemble (Dynamic)
    {
      const f = createFixture();
      if (micro) f.world.setMicroBlock(10, 80, 10, 0xff0000);
      else f.world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff0000);
      f.selectWorldBox(micro);
      const assembled = f.controller.assembleSelection();
      assert.ok(assembled, `${mode} dynamic assembly should succeed`);
      f.assertSelectionCleared(`${mode} assemble dynamic`);
    }

    // Assemble (Kinematic)
    {
      const f = createFixture();
      if (micro) f.world.setMicroBlock(10, 80, 10, 0xff0000);
      else f.world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff0000);
      f.selectWorldBox(micro);
      const assembled = f.controller.assembleSelectionKinematic();
      assert.ok(assembled, `${mode} kinematic assembly should succeed`);
      f.assertSelectionCleared(`${mode} assemble kinematic`);
    }

    // Copy & Cut
    for (const action of ['copySelectionSmart', 'cutSelectionSmart', 'copySelectionAsBlockSet'] as const) {
      const f = createFixture();
      if (micro) f.world.setMicroBlock(10, 80, 10, 0xff0000);
      else f.world.setBlock(10, 50, 10, BlockTypes.COLOR_BLOCK, false, 0xff0000);
      f.selectWorldBox(micro);
      const result = f.controller[action]();
      assert.ok(result, `${mode} ${action} should succeed`);
      f.assertSelectionCleared(`${mode} ${action}`);
    }
  }
});

test('entity selection actions clear selection, anchor, gizmo, and UI state after execution', () => {
  const setupEntity = () => {
    const f = createFixture();
    const contraption = new Contraption(
      1,
      [
        { localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK, color: 0xff0000, entityId: 'root' },
        { localX: 1, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK, color: 0xff0000, entityId: 'root' },
        { localX: 2, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK, color: 0xff0000, entityId: 'root' },
      ],
      new THREE.Vector3(0, 50, 0),
      f.scene,
      { rootComponentId: 'root' },
    );
    contraption.stopAllNodeScripts();
    f.manager.registerContraption(contraption);
    f.controller.selectedBlockSelection = {
      contraption,
      nodeId: 'root',
      blocks: [contraption.blocks[0]],
      bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 },
      confirmedRange: { pointA: { x: 0, y: 0, z: 0 }, pointB: { x: 0, y: 0, z: 0 } },
    };
    f.controller.selectorLevel = { contraption, nodeId: 'root' };
    f.controller.selectorRange = { contraption, nodeId: 'root', pointA: { x: 0, y: 0, z: 0 }, pointB: { x: 0, y: 0, z: 0 } };
    f.controller.selectionShapeAnchor = {
      cornerA: { x: 0, y: 0, z: 0 },
      cornerB: { x: 0, y: 0, z: 0 },
      micro: false,
    };
    f.store.updateToolPanelMode();
    assert.equal(f.store.getSnapshot().selector.hasSelection, true);
    f.clearedGuides.length = 0;
    return { ...f, contraption };
  };

  for (const action of [
    'fillSelectionBlocks',
    'paintSelectionBlocks',
    'deleteSelectionBlocks',
    'copySelectionSmart',
    'cutSelectionSmart',
    'createChildFromSelectedBlocks',
  ] as const) {
    const f = setupEntity();
    f.controller[action]();
    f.assertSelectionCleared(`entity ${action}`);
  }
});

test('non-executing selection adjustments keep selection active', () => {
  const f = createFixture();
  f.selectWorldBox(false);

  f.controller.setSelectorShape('cylinder');
  assert.equal(f.controller.hasActiveSelection(), true, 'shape switch keeps selection');
  assert.equal(f.store.getSnapshot().selector.hasSelection, true);

  assert.equal(f.controller.rotateSelection(1, 'y'), true);
  assert.equal(f.controller.hasActiveSelection(), true, 'rotate keeps selection');
  assert.equal(f.store.getSnapshot().selector.hasSelection, true);
});
