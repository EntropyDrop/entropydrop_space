import { worldStub, requireValue } from './fixtures.ts';
import { setNodeScript } from '../../engine/test/script-helpers.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import {
  PlayerController,
  SpecialTool
} from '../src/engine/controls/PlayerController.ts';
import { ActionDomain } from '@entropydrop/space-engine/actions/BasicActions.ts';
import { ContraptionPhysics } from '@entropydrop/space-engine/physics/ContraptionPhysics.ts';
import {
  SceneRenderer,
  WRENCH_GIZMO_ROTATION_RADIUS
} from '../src/engine/render/SceneRenderer.ts';
import { TransformGizmo, TRANSFORM_GIZMO_ROTATION_RADIUS, transformAxis, transformViewCamera } from '../src/engine/render/TransformGizmo.ts';
import { BlockTypes } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import {
  bendPoint,
  bendPointForView,
  setTorusViewCorrection,
  unbendDirection,
  TORUS_SPAWN_X,
  TORUS_SPAWN_Z
} from '@entropydrop/space-engine/torus/TorusWorld.ts';

/**
 * Selector copies entity/component selections; Hammer builds inventory items;
 * Wrench grabs dynamic bodies and starts or stops pointed entities.
 */

async function makeContraptionWithChildren() {
  const scene = new THREE.Scene();
  const contraption = new Contraption(
    1,
    [
      { localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK },
      { localX: 0, localY: 1, localZ: 0, block: BlockTypes.COLOR_BLOCK },
      { localX: 2, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }
    ],
    new THREE.Vector3(10, 20, 10),
    scene,
    {
      rootComponentId: 'root',
      childEntities: [
        { id: 'arm', parentId: 'root', kind: 'child', pivot: [0.5, 0.5, 0.5], blockKeys: [['0', '1', '0']] },
        { id: 'hand', parentId: 'arm', kind: 'child', pivot: [0.5, 1.5, 0.5], blockKeys: [['2', '0', '0']] }
      ]
    }
  );
  await setNodeScript(contraption, 'root', 'self.applyForce([0, 100, 0]);');
  await setNodeScript(contraption, 'arm', 'self.setLocalSpin([0, 1, 0], 60);');
  contraption.setNodeScriptEnabled('arm', false);
  return contraption;
}

test('serializing the root subtree rebuilds identical structure, scripts, and toggles', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const original = await makeContraptionWithChildren();

  const slot = original.serializeSubtree('root');
  assert.equal(requireValue(slot).blockCount, 3);
  assert.equal(requireValue(slot).nodeCount, 3);
  assert.equal(requireValue(slot).scripts.length, 2);
  assert.equal(requireValue(slot).enabled.length, 3);

  const copy = manager.buildFromSlot(slot, new THREE.Vector3(30, 40, 30));
  assert.ok(copy);
  assert.notEqual(copy.publicId, original.publicId, 'an inventory-built entity must receive a fresh random id');
  assert.equal(copy.blocks.length, 3, 'block count should match');
  assert.equal(requireValue(copy.getEntityNode('arm')).parentId, 'root');
  assert.equal(requireValue(copy.getEntityNode('hand')).parentId, 'arm', 'component hierarchy should remain');
  assert.equal(copy.getNodeScript('arm'), 'self.setLocalSpin([0, 1, 0], 60);', 'script code should match');
  assert.equal(copy.isNodeScriptEnabled('arm'), false, 'enabled state should match');
  assert.equal(copy.isNodeScriptEnabled('hand'), true);
  // The source entity remains unchanged.
  assert.equal(original.blocks.length, 3);
  assert.equal(manager.contraptions.includes(copy), true, 'the new entity should be registered');
});

test('rebuilding a serialized child subtree preserves its component id as the new root', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const original = await makeContraptionWithChildren();

  const slot = original.serializeSubtree('arm');
  assert.equal(requireValue(slot).blockCount, 2, 'arm and hand should contribute two blocks');
  assert.equal(requireValue(slot).nodeCount, 2);
  assert.equal(requireValue(slot).rootComponentId, 'arm', 'the independent subtree keeps its original root id');
  assert.deepEqual(requireValue(slot).childEntities.map(child => child.id), ['hand']);

  const copy = manager.buildFromSlot(slot, new THREE.Vector3(0, 0, 0));
  assert.ok(copy);
  assert.equal(copy.blocks.length, 2);
  const armBlocks = copy.blocks.filter(b => b.entityId === 'arm');
  assert.equal(armBlocks.length, 1, 'the original arm block should remain owned by arm');
  const handBlocks = copy.blocks.filter(b => b.entityId === 'hand');
  assert.equal(handBlocks.length, 1, 'the hand component should remain');
  assert.equal(requireValue(copy.getEntityNode('hand')).parentId, 'arm', 'hand should attach to the preserved subtree root');
  assert.equal(copy.getNodeScript('arm'), 'self.setLocalSpin([0, 1, 0], 60);', 'arm script should keep its id');
  assert.equal(copy.isNodeScriptEnabled('arm'), false, 'arm enabled state should keep its id');
});

test('serializing several subtrees attaches them below one explicit root', () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const original = new Contraption(
    2,
    [
      { localX: 1, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK, entityId: 'arm' },
      { localX: -1, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK, entityId: 'wing' }
    ],
    new THREE.Vector3(),
    scene,
    {
      rootComponentId: 'root',
      childEntities: [
        { id: 'arm', parentId: 'root', collisionEnabled: false },
        { id: 'wing', parentId: 'root' }
      ]
    }
  );

  const slot = original.serializeSubtrees(['arm', 'wing']);

  assert.equal(requireValue(slot).rootComponentId, 'selection', 'the merged selection has one explicit synthetic root');
  assert.equal(requireValue(slot).nodeCount, 3);
  assert.deepEqual(requireValue(slot).childEntities.map(child => [child.id, child.parentId]), [
    ['arm', 'selection'],
    ['wing', 'selection']
  ]);
  const copy = manager.buildFromSlot(slot, new THREE.Vector3());
  assert.ok(copy);
  assert.equal(requireValue(copy.getEntityNode('arm')).parentId, 'selection');
  assert.equal(requireValue(copy.getEntityNode('wing')).parentId, 'selection');
  assert.equal(copy.isNodeCollisionEnabled('arm'), false);
});

test('recursive selection collects a component and all descendants', async () => {
  const controller = Object.create(PlayerController.prototype);
  const contraption = await makeContraptionWithChildren();

  const armSubtree = controller.collectSubtreeIds(contraption, 'arm');
  assert.deepEqual([...armSubtree].sort(), ['arm', 'hand']);

  const rootSubtree = controller.collectSubtreeIds(contraption, 'root');
  assert.deepEqual([...rootSubtree].sort(), ['arm', 'hand', 'root']);
});

test('selector copy switches to Hammer and confirms the new entity after left-click preview', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const original = await makeContraptionWithChildren();
  manager.contraptions.push(original);
  // Running entities allow only whole selection; stop scripts before selecting a subregion.
  original.stopAllNodeScripts();
  assert.equal(original.scriptStatus, 'stopped');

  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.SELECTOR;
  controller.contraptions = manager;
  controller.inventorySlots = new Array(8).fill(null);
  controller.selectedInventoryIndex = 0;
  controller.selectedSubtree = null;
  controller.keys = {};
  controller.sound = { playBlockPlace() { } };
  controller.ui = { showToast() { }, renderInventoryBar() { } };
  controller.hoveredContraptionHit = {
    contraption: original,
    entityId: 'hand',
    cell: { x: 2, y: 0, z: 0 }
  };

  // 1. Left-click the hand subtree.
  controller.handleLeftClick();
  assert.equal(controller.selectedSubtree.rootId, 'hand');
  assert.deepEqual([...controller.selectedSubtree.nodeIds].sort(), ['hand']);

  // 2. Confirm the component's A/B bounds, then copy with R to slot 0.
  assert.equal(controller.selectAllSelectionBlocks(), true);
  controller.copySelectionToInventory();
  assert.ok(controller.inventorySlots[0]);
  assert.equal(controller.inventorySlots[0].blockCount, 1);
  assert.equal(controller.activeTool, SpecialTool.HAMMER, 'successful copy should switch to Hammer');

  // 3. Preview with Hammer left-click, then build with Enter.
  controller.currentRaycast = {
    hit: true as const,
    hitPos: { x: 5, y: 6, z: 7 },
    normal: { x: 0, y: 1, z: 0 }
  };
  const before = manager.contraptions.length;
  controller.handleLeftClick();
  assert.equal(manager.contraptions.length, before, 'Hammer preview must not create an entity');
  controller.handleKeyDown({ code: 'Enter', preventDefault() {} } as KeyboardEvent);
  assert.equal(manager.contraptions.length, before + 1, 'Enter should create the previewed entity');
  const pasted = manager.contraptions[manager.contraptions.length - 1];
  assert.equal(pasted.blocks.length, 1);
  // Entity position equals placement origin plus localCenter; the collider bottom is one cell beyond the hit face.
  const pastedBox = pasted.getCollisionWorldAABBs()[0];
  assert.ok(Math.abs(pastedBox.minY - 7) < 1e-6, 'paste position should be one cell beyond the hit face at y=7');
});

test('pasting an empty slot reports a message and creates no entity', () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.HAMMER;
  controller.contraptions = manager;
  controller.inventorySlots = new Array(8).fill(null);
  controller.selectedInventoryIndex = 0;
  const toasts: string[] = [];
  controller.ui = { showToast: (m: string) => toasts.push(m) };
  controller.currentRaycast = { hit: true as const, hitPos: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } };

  controller.handleLeftClick();
  assert.equal(manager.contraptions.length, 0);
  assert.ok(toasts.some(m => m.includes('empty')));
});

test('Selector right-click never builds inventory contents', () => {
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.SELECTOR;
  let built = 0;
  controller.pasteInventorySlot = () => { built++; };

  controller.handleRightClick();

  assert.equal(built, 0);
});

test('Wrench ignores running entities and lifts only after an explicit stop', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);
  assert.equal(entity.scriptStatus, 'running');

  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.world = {};
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = { contraption: entity, entityId: 'root', point: new THREE.Vector3(0, 0, 5) };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = new THREE.PerspectiveCamera();
  controller.physics = { getEyePosition: () => new THREE.Vector3() };
  controller.performBasicAction = PlayerController.prototype.performBasicAction.bind(controller);

  // Body clicks preserve runtime state until the user explicitly stops playback.
  entity.getComponentState('root').preserved = 42;
  controller.handleLeftClick();
  assert.equal(entity.isNodeScriptEnabled('root'), true);
  assert.equal(entity.getComponentState('root').preserved, 42);
  assert.equal(entity.scriptStatus, 'running');
  assert.equal(entity.isPhysicsSimulationEnabled(), true);
  assert.equal(entity.isCollisionSimulationEnabled(), true);
  assert.equal(controller.wrenchGrab == null, true);
  assert.equal(controller.releaseWrenchGrab(), false);

  assert.equal(controller.stopHoveredEntity(), true);
  controller.handleLeftClick();
  assert.equal(entity.isNodeScriptEnabled('root'), false);
  assert.equal(entity.isNodeScriptEnabled('arm'), false);
  assert.equal(entity.getComponentState('root').preserved, undefined, 'explicit Stop resets runtime state');
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'a stopped entity can use the drag servo');
  assert.equal(entity.isCollisionSimulationEnabled(), false);
  assert.ok(controller.wrenchGrab);

  // Release grab: keeps scripts stopped, leaves physics active, and restores collision
  assert.equal(controller.releaseWrenchGrab(), true);
  assert.equal(controller.wrenchGrab, null);
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'releasing left click keeps decoupled physics simulation active');
  assert.equal(entity.isCollisionSimulationEnabled(), true, 'releasing left click restores collision simulation');

  // Right click opens entity action menu
  let openedMenuTarget: any = null;
  controller.ui = {
    showToast() { },
    showEntityContextMenu(target: any) {
      openedMenuTarget = target;
      return true;
    }
  };
  controller.startHoveredEntity = PlayerController.prototype.startHoveredEntity.bind(controller);
  controller.isEntityRunning = PlayerController.prototype.isEntityRunning.bind(controller);
  assert.equal(controller.handleRightClick(), true);
  assert.equal(openedMenuTarget, entity);

  // Starting the entity runs scripts and restores physics simulation
  controller.startHoveredEntity();
  assert.equal(entity.isNodeScriptEnabled('root'), true);
  assert.equal(entity.isNodeScriptEnabled('arm'), true);
  assert.equal(entity.scriptStatus, 'running', 'starting entity starts stopped entity');
  assert.equal(entity.isPhysicsSimulationEnabled(), true, 'starting entity re-enables physics simulation');
  assert.equal(entity.isCollisionSimulationEnabled(), true, 'starting entity keeps collision enabled');
});

test('Wrench hold grabs the exact dynamic-body point and releases cleanly', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);

  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.world = {};
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = { contraption: entity, entityId: 'root', point: new THREE.Vector3(0, 0, 5) };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = new THREE.PerspectiveCamera();
  controller.camera.position.set(0, 0, 0);
  controller.camera.rotation.set(0, 0, 0, 'YXZ');
  controller.physics = {
    update() { },
    getEyePosition() { return new THREE.Vector3(0, 0, 0); },
    position: new THREE.Vector3(),
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };

  entity.stopAllNodeScripts();
  controller.handleLeftClick();

  assert.ok(controller.wrenchGrab, 'wrench left-click must initiate a point grab');
  assert.equal(controller.wrenchGrab.contraption, entity);
  assert.equal(controller.wrenchGrab.bodyId, 'root');
  assert.equal(controller.wrenchGrab.targetDistance, 5);

  controller.camera.position.set(0, 5, 0);
  controller.update(1 / 60);

  assert.ok(entity.velocity.length() > 0, 'grab must immediately constrain the body toward the locked point');
  assert.equal(entity.appliedForces.length(), 0, 'grab strength must not depend on finite force or body mass');

  assert.equal(controller.releaseWrenchGrab(), true);
  assert.equal(controller.wrenchGrab, null);
});

test('Wrench left-click lifts a stopped entity', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);
  entity.stopAllNodeScripts();

  const controller = Object.create(PlayerController.prototype) as any;
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: entity.position.clone()
  };
  controller.camera = new THREE.PerspectiveCamera();
  controller.physics = { getEyePosition: () => new THREE.Vector3() };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };

  assert.equal(controller.startWrenchGrab(), true);
  assert.ok(controller.wrenchGrab, 'left-click grab succeeds on stopped entity');
  assert.equal(controller.wrenchGrab.contraption, entity);
  assert.equal(controller.releaseWrenchGrab(), true);
  assert.equal(controller.wrenchGrab, null);
  assert.equal(entity.scriptStatus, 'stopped');
});

test('Wrench rejects repeated grabs of a running server entity without sending Stop', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  entity.serverManaged = true;
  entity.serverCanControl = true;
  entity.serverCanEdit = true;
  manager.registerContraption(entity);
  assert.equal(entity.scriptStatus, 'running');

  let clickCount = 0;
  let serverRunStateCalls: any[] = [];
  let stopScriptsCalls = 0;

  const controller = Object.create(PlayerController.prototype) as any;
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.world = {};
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: new THREE.Vector3(0, 0, 5),
    distance: 5
  };
  controller.camera = new THREE.PerspectiveCamera();
  controller.physics = { getEyePosition: () => new THREE.Vector3() };
  controller.sound = {
    playWrenchClick() {
      clickCount++;
    }
  };
  controller.ui = { showToast() { } };
  controller.performBasicAction = (cmd: any) => {
    if (cmd?.action === 'stop-scripts') {
      stopScriptsCalls++;
    }
    return PlayerController.prototype.performBasicAction.call(controller, cmd);
  };
  controller.setServerEntityRunStateHandler((contraption: any, desiredState: string) => {
    serverRunStateCalls.push({ id: contraption.id, desiredState });
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    assert.equal(controller.startWrenchGrab(), false);
    assert.equal(controller.wrenchGrab == null, true);
    assert.equal(entity.scriptStatus, 'running');
    assert.equal(entity.isPhysicsSimulationEnabled(), true);
    assert.equal(entity.isCollisionSimulationEnabled(), true);
  }
  assert.equal(controller.releaseWrenchGrab(), false);
  assert.equal(clickCount, 0);
  assert.equal(stopScriptsCalls, 0);
  assert.deepEqual(serverRunStateCalls, []);
  assert.equal(entity.wrenchManipulationRevision || 0, 0);

});

test('Wrench grabs a stopped server entity without starting its scripts', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  entity.serverManaged = true;
  entity.serverCanControl = true;
  entity.serverCanEdit = true;
  entity.serverDesiredRunState = 'stopped';
  entity.stopAllNodeScripts();
  manager.registerContraption(entity);

  const controller = Object.create(PlayerController.prototype) as any;
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.world = {};
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: new THREE.Vector3(0, 0, 5),
    distance: 5
  };
  controller.camera = new THREE.PerspectiveCamera();
  controller.physics = { getEyePosition: () => new THREE.Vector3() };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };

  // Left click grab
  controller.handleLeftClick();
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.serverDesiredRunState, 'stopped');
  assert.equal(entity.isWrenchGrabbed, true);

  // Re-invoking left click while grabbed keeps it grabbed and stopped
  controller.handleLeftClick();
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.serverDesiredRunState, 'stopped');

  // Attempting to execute start-scripts while wrench-grabbed is rejected
  const actionResult = controller.performBasicAction({
    domain: ActionDomain.ENTITY,
    action: 'start-scripts',
    target: { contraption: entity }
  });
  assert.equal(actionResult.ok, false);
  assert.equal(entity.scriptStatus, 'stopped');

  // Releasing grab keeps scripts stopped while leaving local L0 physics active
  controller.releaseWrenchGrab();
  assert.equal(entity.scriptStatus, 'stopped');
  assert.equal(entity.isPhysicsSimulationEnabled(), true);
  assert.equal(entity.serverDesiredRunState, 'stopped');
});

test('component pivot updates preserve rotated component and descendant voxel positions', async () => {
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts();
  entity.quaternion.setFromEuler(new THREE.Euler(0.15, 0.6, -0.1));
  const arm = entity.getEntityNode('arm');
  requireValue(arm).localQuaternion.setFromEuler(new THREE.Euler(0.2, -0.35, 0.1));
  requireValue(arm).group.quaternion.copy(requireValue(arm).localQuaternion);
  entity.updateTransform();

  const before = entity.blocks.map(block => entity.getBlockWorldCenter(block));
  const result = entity.setComponentPivot('arm', [1.35, 0.8, -0.25], {
    requireStopped: true,
    allowDynamic: true
  });

  assert.equal(result.ok, true);
  assert.deepEqual(requireValue(entity.getEntityNode('arm')).pivotLocal.toArray(), [1.35, 0.8, -0.25]);
  for (let index = 0; index < entity.blocks.length; index++) {
    assert.ok(
      entity.getBlockWorldCenter(entity.blocks[index]).distanceTo(before[index]) < 1e-7,
      `block ${index} should stay fixed while the arm pivot moves`
    );
  }
});

test('a stopped dynamic root pivot can move without moving its subtree', async () => {
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts();
  entity.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 3);
  entity.updateTransform();
  const before = entity.blocks.map(block => entity.getBlockWorldCenter(block));
  const oldPivot = requireValue(entity.getEntityNode('root')).pivotLocal.clone();
  const nextPivot = oldPivot.clone().add(new THREE.Vector3(0.75, -0.2, 0.4));

  const result = entity.setComponentPivot('root', nextPivot, {
    requireStopped: true,
    allowDynamic: true
  });

  assert.equal(result.ok, true);
  assert.ok(requireValue(entity.getEntityNode('root')).pivotLocal.distanceTo(nextPivot) < 1e-9);
  for (let index = 0; index < entity.blocks.length; index++) {
    assert.ok(
      entity.getBlockWorldCenter(entity.blocks[index]).distanceTo(before[index]) < 1e-7,
      `block ${index} should stay fixed while the root pivot moves`
    );
  }
});

test('pivot reset returns root and child pivots to their default centers without moving voxels', async () => {
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts();
  entity.quaternion.setFromEuler(new THREE.Euler(0.2, -0.45, 0.1));
  entity.updateTransform();
  const before = entity.blocks.map(block => entity.getBlockWorldCenter(block));

  assert.equal(entity.setComponentPivot('root', [2.1, -0.4, 1.7], {
    requireStopped: true,
    allowDynamic: true
  }).ok, true);
  assert.equal(entity.setComponentPivot('arm', [1.8, 0.2, -0.6], {
    requireStopped: true,
    allowDynamic: true
  }).ok, true);

  const rootResult = entity.resetComponentPivot('root', {
    requireStopped: true,
    allowDynamic: true
  });
  const armResult = entity.resetComponentPivot('arm', {
    requireStopped: true,
    allowDynamic: true
  });

  assert.equal(rootResult.ok, true);
  assert.equal(armResult.ok, true);
  assert.ok(requireValue(entity.getEntityNode('root')).pivotLocal.distanceTo(entity.localCenter) < 1e-9);
  assert.equal(entity.rootPivotOverride, null, 'root reset should restore automatic/default pivot semantics');
  assert.deepEqual(requireValue(entity.getEntityNode('arm')).pivotLocal.toArray(), [0.5, 1.5, 0.5]);
  for (let index = 0; index < entity.blocks.length; index++) {
    assert.ok(
      entity.getBlockWorldCenter(entity.blocks[index]).distanceTo(before[index]) < 1e-7,
      `block ${index} should stay fixed while pivots reset`
    );
  }
});

test('Wrench uses Modeling arrows and rotation arcs with no scale geometry or scale picking', () => {
  const renderer: any = Object.create(SceneRenderer.prototype);
  renderer.scene = new THREE.Scene();
  renderer.setupWrenchPivotGizmo();
  const modeling = new TransformGizmo();
  try {
    const objects = renderer.wrenchPivotGizmo.children;
    assert.deepEqual([...new Set(objects.map((object: import('three').Object3D) => object.userData.transformHandle))].sort(), [
      'move-x', 'move-y', 'move-z', 'rotate-x', 'rotate-y', 'rotate-z'
    ]);
    assert.equal(objects.some((object: import('three').Mesh) => object.geometry.type === 'BoxGeometry'), false);
    for (const object of objects) {
      const reference: any = modeling.group.children.find((candidate: any) =>
        candidate.userData.transformHandle === object.userData.transformHandle && candidate.geometry.type === object.geometry.type);
      assert.ok(reference, 'every Wrench visual comes from the Modeling handle design');
      assert.deepEqual(object.geometry.parameters, reference.geometry.parameters);
      assert.deepEqual(object.position.toArray(), reference.position.toArray());
      assert.deepEqual(object.quaternion.toArray(), reference.quaternion.toArray());
      assert.equal(object.material.color.getHex(), reference.material.color.getHex());
    }
    const position = new THREE.Vector3(1, 2, 3);
    const rotation = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.4);
    renderer.setWrenchPivotGizmo(position, rotation, 2, 'move-x');
    const material = (key: string) => objects.find((object: import('three').Object3D) => object.userData.transformHandle === key).material;
    assert.equal(renderer.wrenchPivotGizmo.visible, true);
    assert.deepEqual(renderer.wrenchPivotGizmo.position.toArray(), position.toArray());
    assert.deepEqual(renderer.wrenchPivotGizmo.quaternion.toArray(), rotation.toArray());
    assert.deepEqual(renderer.wrenchPivotGizmo.scale.toArray(), [2, 2, 2]);
    assert.equal(material('move-x').color.getHex(), 0xffdc73);
    renderer.setWrenchPivotGizmo(position, rotation, 2, 'move-x', 'rotate-y');
    assert.equal(material('move-x').color.getHex(), 0xff5757);
    assert.equal(material('rotate-y').color.getHex(), 0xffdc73);
    assert.equal(WRENCH_GIZMO_ROTATION_RADIUS, TRANSFORM_GIZMO_ROTATION_RADIUS,
      'Wrench drag sensitivity must use the rendered rotation radius');

    const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 1000);
    camera.position.set(4, 3, 6); camera.lookAt(0, 0, 0);
    setTorusViewCorrection(camera.position);
    const view = transformViewCamera(camera);
    renderer.setWrenchPivotGizmo(new THREE.Vector3(), new THREE.Quaternion(), 1);
    modeling.setPose(new THREE.Vector3(), new THREE.Quaternion(), 1);
    const cube = new THREE.Vector3(1.38, 0, 0);
    const ray = new THREE.Ray(view.position.clone(), bendPointForView(cube.x, cube.y, cube.z).sub(view.position).normalize());
    assert.equal(modeling.pick(ray)?.key, 'scale-x');
    assert.equal(renderer.raycastWrenchPivotGizmoBent(ray.origin, ray.direction), null);
    renderer.clearWrenchPivotGizmo();
    assert.equal(renderer.wrenchPivotGizmo.visible, false);
    assert.equal(renderer.raycastWrenchPivotGizmoBent(ray.origin, ray.direction), null);
  } finally {
    modeling.dispose(); renderer.wrenchTransformGizmo.dispose(); setTorusViewCorrection(null);
  }
});

test('Wrench picks each visible arrow and rotation arc at different orientations and distances', () => {
  const renderer: any = Object.create(SceneRenderer.prototype);
  renderer.scene = new THREE.Scene();
  renderer.setupWrenchPivotGizmo();
  const camera = new THREE.PerspectiveCamera(60, 1.5, 0.1, 1000);
  camera.position.set(4, 3, 6); camera.lookAt(0, 0, 0);
  setTorusViewCorrection(camera.position);
  try {
    const view = transformViewCamera(camera);
    const controller: any = Object.assign(Object.create(PlayerController.prototype), {
      _activeTool: SpecialTool.WRENCH, sceneRenderer: renderer, camera,
    });
    for (const rotation of [new THREE.Quaternion(), new THREE.Quaternion().setFromEuler(new THREE.Euler(0.35, 0.6, 0.2))]) {
      for (const size of [0.6, 1.2, 2]) {
        controller.wrenchPivotTarget = { position: new THREE.Vector3(), quaternion: rotation, axisLength: size };
        renderer.setWrenchPivotGizmo(new THREE.Vector3(), rotation, size);
        for (const kind of ['move', 'rotate'] as const) for (const axis of ['x', 'y', 'z'] as const) {
          let point = transformAxis(axis).multiplyScalar(0.97);
          if (kind === 'rotate') {
            const u = axis === 'x' ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
            const v = transformAxis(axis).cross(u);
            const angle = -0.12 * Math.PI + 16 / 64 * Math.PI * 1.75;
            point = u.multiplyScalar(Math.cos(angle) * WRENCH_GIZMO_ROTATION_RADIUS)
              .addScaledVector(v, Math.sin(angle) * WRENCH_GIZMO_ROTATION_RADIUS);
          }
          renderer.wrenchPivotGizmo.localToWorld(point);
          const bent = bendPointForView(point.x, point.y, point.z);
          const ray = new THREE.Ray(view.position.clone(), bent.sub(view.position).normalize());
          const hit = renderer.raycastWrenchPivotGizmoBent(ray.origin, ray.direction);
          assert.equal(hit?.handleKey, `${kind}-${axis}`, `${kind}-${axis} at scale ${size}`);
          // Straight pick segments approximate the torus-bent cylinder between
          // its endpoints, so recovered flat points have sub-millimetre error.
          assert.ok(hit.worldPoint.distanceTo(point) < 0.001 * size,
            `${kind}-${axis}: flat hit error ${hit.worldPoint.distanceTo(point)}`);
          const pixel = bendPointForView(point.x, point.y, point.z).project(view);
          assert.equal(controller.updateWrenchGizmoPointerHover({
            clientX: (pixel.x + 1) * (globalThis.innerWidth || 1) / 2,
            clientY: (1 - pixel.y) * (globalThis.innerHeight || 1) / 2,
          })?.handleKey, `${kind}-${axis}`, 'pointer picking follows the rendered camera');
        }
      }
    }
  } finally { renderer.wrenchTransformGizmo.dispose(); setTorusViewCorrection(null); }
});

test('Wrench displays the selected component pivot while body clicks still point-grab the entity', async () => {
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts();
  entity.setComponentPivot('arm', [1.8, 0.2, -0.6], {
    requireStopped: true,
    allowDynamic: true
  });
  const node = entity.getEntityNode('arm');
  const originalPivot = requireValue(node).pivotLocal.clone();
  const pivotWorld = entity.getEntityNodeWorldPosition('arm');
  const gizmoCalls: any[][] = [];
  let grabs = 0;
  const controller: any = Object.create(PlayerController.prototype);
  Object.assign(controller, {
    _activeTool: SpecialTool.WRENCH,
    contraptions: { contraptions: [entity] },
    physics: { getEyePosition: () => pivotWorld.clone().add(new THREE.Vector3(0, 0, 4)) },
    sceneRenderer: {
      setWrenchPivotGizmo(...args: unknown[]) { gizmoCalls.push(args); },
      setWrenchTether() { }
    },
    wrenchGrab: null,
    wrenchPivotTarget: null,
    startWrenchGrab() { grabs++; }
  });

  const displayed = controller.updateWrenchPivotGizmo({ contraption: entity, entityId: 'arm' });
  assert.equal(displayed.nodeId, 'arm');
  assert.ok(displayed.position.distanceTo(pivotWorld) < 1e-9);
  assert.ok((gizmoCalls[0][0] as THREE.Vector3).distanceTo(pivotWorld) < 1e-9);
  assert.equal(gizmoCalls.length, 1);
  assert.equal(gizmoCalls[0].length, 5, 'display carries both hover and active handle state');
  controller.handleLeftClick();

  assert.equal(grabs, 1);
  assert.ok(requireValue(node).pivotLocal.distanceTo(originalPivot) < 1e-9);
});

function makeWrenchGizmoController(entity: import('@entropydrop/space-engine/contraption/Contraption.ts').Contraption, manager: Pick<import('@entropydrop/space-engine/contraption/ContraptionManager.ts').ContraptionManager, 'contraptions'>, camera: import('three').PerspectiveCamera) {
  const controller: any = Object.create(PlayerController.prototype);
  Object.assign(controller, {
    _activeTool: SpecialTool.WRENCH,
    contraptions: manager,
    camera,
    physics: { getEyePosition: () => camera.position.clone() },
    sceneRenderer: {
      setWrenchPivotGizmo() { },
      clearWrenchPivotGizmo() { },
      setWrenchTether() { }
    },
    sound: { playWrenchClick() { } },
    ui: { showToast() { } },
    wrenchGrab: null,
    wrenchPivotTarget: null,
    hoveredWrenchGizmoHandle: null,
    activeWrenchGizmoDrag: null,
    isLocked: false
  });
  controller.performBasicAction = PlayerController.prototype.performBasicAction.bind(controller);
  controller.updateWrenchPivotGizmo({ contraption: entity, entityId: 'root' });
  return controller;
}

test('Wrench retains handles while aiming across the gap to an arrow, and clears them outside edit range', async () => {
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.copy(entity.position).add(new THREE.Vector3(0, 0, 4));
  camera.lookAt(entity.position);
  const controller = makeWrenchGizmoController(entity, { contraptions: [entity] }, camera);
  try {
    assert.equal(controller.updateWrenchPivotGizmo(null)?.contraption, entity);
    camera.position.copy(entity.position).add(new THREE.Vector3(0, 0, 20));
    assert.equal(controller.updateWrenchPivotGizmo(null), null);
    assert.equal(controller.wrenchPivotTarget, null);
  } finally { entity.dispose(); }
});

for (const serverManaged of [false, true]) {
  test(`Wrench gizmo poses stay fixed across render phases (${serverManaged ? 'network' : 'local'})`, async () => {
    const manager = new ContraptionManager(new THREE.Scene(), worldStub({}), null, null);
    const entity = await makeContraptionWithChildren();
    entity.stopAllNodeScripts();
    manager.registerContraption(entity);
    entity.serverManaged = serverManaged;
    entity.serverExecutesLocally = false;
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    camera.position.copy(entity.position).add(new THREE.Vector3(0, 0, 10));
    camera.lookAt(entity.position);
    camera.updateMatrixWorld(true);
    const controller = makeWrenchGizmoController(entity, manager, camera);

    for (const kind of ['move', 'rotate']) {
      const axis = kind === 'move' ? 'x' : 'z';
      controller.startWrenchGizmoDrag({
        handleKey: `${kind}-${axis}`, kind, axis,
        worldPoint: entity.position.clone().add(new THREE.Vector3(1, 0, 0))
      }, { clientX: 200, clientY: 200 });
      controller.updateWrenchGizmoDrag({ clientX: 260, clientY: 140 });
      const expected = [...entity.entityNodes.values()].map(node => node.group.matrixWorld.clone());
      const assertPresentation = () => {
        // Mouse events are not synchronized with the 20 Hz simulation clock.
        for (const alpha of [0.8, 0.95, 0, 0.25, 0.5]) {
          manager.beginRenderInterpolation(alpha);
          [...entity.entityNodes.values()].forEach((node, index) => {
            node.group.matrixWorld.elements.forEach((value, element) => {
              assert.ok(Math.abs(value - expected[index].elements[element]) < 1e-8,
                `${kind} dragged geometry must not rewind at render alpha ${alpha}`);
            });
          });
          manager.endRenderInterpolation();
        }
      };
      assertPresentation();
      controller.releaseWrenchGizmoDrag();
      assertPresentation();
    }
  });
}

test('a locally grabbed network replica renders consecutive physics ticks without rewinding', () => {
  const scene = new THREE.Scene();
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  manager.setPhysics(new ContraptionPhysics(world as any));
  const entity = new Contraption(2,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5), scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0 });
  entity.useGravity = false;
  entity.serverManaged = true;
  entity.serverExecutesLocally = false;
  manager.registerContraption(entity);
  const eye = new THREE.Vector3();
  const camera = new THREE.PerspectiveCamera();
  camera.lookAt(entity.position);
  const controller: any = Object.create(PlayerController.prototype);
  Object.assign(controller, {
    _activeTool: SpecialTool.WRENCH, contraptions: manager, camera,
    hoveredContraptionHit: { contraption: entity, entityId: 'root', point: entity.position.clone() },
    sound: { playWrenchClick() {} }, ui: { showToast() {} },
    physics: { update() {}, getEyePosition: () => eye.clone(), position: eye, velocity: new THREE.Vector3() },
    updateCameraPosition() {}
  });
  entity.stopAllNodeScripts();
  controller.startWrenchGrab();
  eye.x = 4;
  assert.equal(entity.wrenchManipulationRevision, 1, 'starting a drag must fence in-flight remote downloads');
  let previousRenderedX = entity.position.x;
  for (let tick = 0; tick < 30; tick++) {
    controller.updateSimulation(0.05);
    manager.update(0.05, {});
    for (let frame = 0; frame < 6; frame++) {
      manager.beginRenderInterpolation(frame / 6);
      const x = entity.rootGroup.position.x;
      assert.ok(x >= previousRenderedX - 1e-8,
        `the next render must not rewind to an old network pose: ${previousRenderedX} -> ${x}`);
      previousRenderedX = x;
      manager.endRenderInterpolation();
    }
  }
  assert.ok(entity.position.x > 3.5, 'the test must actually move the entity');
  assert.equal(entity.serverExecutesLocally, false, 'manual dragging must not grant script execution');
  controller.releaseWrenchGrab();
  manager.beginRenderInterpolation(0);
  assert.ok(entity.rootGroup.position.distanceTo(entity.position) < 1e-8, 'release freezes the final pose');
  manager.endRenderInterpolation();
  // Once released, remote interpolation history belongs to the pose stream again.
  entity.previousPosition.x -= 1;
  const replicaHistory = entity.previousPosition.clone();
  entity.update(0.05);
  assert.deepEqual(entity.previousPosition, replicaHistory);
});

test('Wrench COM translation handle drags the whole stopped entity on its local axis', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);
  entity.stopAllNodeScripts();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.copy(entity.position).add(new THREE.Vector3(0, 0, 10));
  camera.lookAt(entity.position);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  const controller = makeWrenchGizmoController(entity, manager, camera);
  const start = entity.position.clone();
  const blockStarts = entity.blocks.map(block => entity.getBlockWorldCenter(block));
  const axisLength = controller.wrenchPivotTarget.axisLength;

  assert.equal(controller.startWrenchGizmoDrag({
    handleKey: 'move-x',
    kind: 'move',
    axis: 'x',
    worldPoint: start.clone().add(new THREE.Vector3(axisLength, 0, 0))
  }, { clientX: 200, clientY: 200 }), true);
  controller.updateWrenchGizmoDrag({ clientX: 280, clientY: 200 });

  assert.ok(entity.position.x > start.x, 'horizontal drag should move along local +X');
  assert.ok(Math.abs(entity.position.y - start.y) < 1e-9);
  assert.ok(Math.abs(entity.position.z - start.z) < 1e-9);
  const translation = entity.position.clone().sub(start);
  for (let index = 0; index < entity.blocks.length; index++) {
    const expected = blockStarts[index].clone().add(translation);
    assert.ok(entity.getBlockWorldCenter(entity.blocks[index]).distanceTo(expected) < 1e-7);
  }
  assert.equal(entity.isPhysicsSimulationEnabled(), false);
  assert.equal(entity.isCollisionSimulationEnabled(), false);
  assert.equal(controller.releaseWrenchGizmoDrag(), true);
  assert.equal(entity.isCollisionSimulationEnabled(), true);
  assert.equal(entity.scriptStatus, 'stopped');
});

test('Wrench COM rotation arrow rotates the whole stopped entity around its local axis', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);
  entity.stopAllNodeScripts();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  camera.position.copy(entity.position).add(new THREE.Vector3(0, 0, 10));
  camera.lookAt(entity.position);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  const controller = makeWrenchGizmoController(entity, manager, camera);
  const startPosition = entity.position.clone();
  const startQuaternion = entity.quaternion.clone();
  const blockStarts = entity.blocks.map(block => entity.getBlockWorldCenter(block));
  const radius = controller.wrenchPivotTarget.axisLength * WRENCH_GIZMO_ROTATION_RADIUS;

  assert.equal(controller.startWrenchGizmoDrag({
    handleKey: 'rotate-z',
    kind: 'rotate',
    axis: 'z',
    worldPoint: startPosition.clone().add(new THREE.Vector3(radius, 0, 0))
  }, { clientX: 200, clientY: 200 }), true);
  controller.updateWrenchGizmoDrag({ clientX: 200, clientY: 120 });

  assert.ok(startQuaternion.angleTo(entity.quaternion) > 0.01, 'drag should rotate around local Z');
  assert.ok(entity.position.distanceTo(startPosition) < 1e-9, 'rotation keeps the COM fixed');
  const deltaRotation = entity.quaternion.clone().multiply(startQuaternion.clone().invert());
  for (let index = 0; index < entity.blocks.length; index++) {
    const expected = blockStarts[index].clone().sub(startPosition)
      .applyQuaternion(deltaRotation).add(startPosition);
    assert.ok(entity.getBlockWorldCenter(entity.blocks[index]).distanceTo(expected) < 1e-7);
  }
  assert.equal(controller.releaseWrenchGizmoDrag(), true);
  assert.equal(entity.isCollisionSimulationEnabled(), true);
  assert.equal(entity.scriptStatus, 'stopped');
});

for (const type of ['kinematic', 'dynamic']) for (const kind of ['move', 'rotate']) {
  test(`Wrench ${kind} edits only the selected ${type} component subtree around its authored pivot`, async t => {
    const entity = await makeContraptionWithChildren();
    t.after(() => entity.dispose());
    entity.stopAllNodeScripts();
    entity.quaternion.setFromEuler(new THREE.Euler(.1, .4, .2));
    entity.updateTransform();
    entity.syncKinematicBodies(0);
    assert.equal(entity.installEntitySlot(entity.serializeSubtree('hand'), 'root',
      entity.position.clone().add(new THREE.Vector3(4, 0, 0))).ok, true);
    const siblingId = [...entity.entityNodes.keys()].find(id => !['root', 'arm', 'hand'].includes(id))!;
    entity.setNodeBodyType('arm', type);
    if (type === 'dynamic') entity.setNodeBodyType('hand', 'dynamic');
    entity.setComponentPivot('arm', [1.8, .2, -.6], { allowDynamic: true });
    const startPivot = entity.getEntityNodeWorldPosition('arm');
    const startRotation = entity.getEntityNodeWorldQuaternion('arm');
    const rootStart = entity.rootGroup.matrixWorld.clone();
    const siblingStart = requireValue(entity.getEntityNode(siblingId)).group.matrixWorld.clone();
    const starts = entity.blocks.map(block => entity.getBlockWorldCenter(block));
    const camera = new THREE.PerspectiveCamera(60, 1, .1, 1000);
    camera.position.copy(startPivot).add(new THREE.Vector3(0, 0, 5));
    camera.lookAt(startPivot);
    camera.updateMatrixWorld(true);
    let saves = 0;
    const controller = makeWrenchGizmoController(entity, {
      contraptions: [entity], saveEntitiesToStorage() { saves++; }
    } as any, camera);
    controller.updateWrenchPivotGizmo({ contraption: entity, entityId: 'arm' });
    controller.wrenchScreenVector = () => new THREE.Vector2(100, 0);
    const axis = kind === 'move' ? 'x' : 'z';
    assert.equal(controller.startWrenchGizmoDrag({ handleKey: `${kind}-${axis}`, kind, axis,
      worldPoint: startPivot.clone().add(new THREE.Vector3(1, 0, 0)) }, { clientX: 200, clientY: 200 }), true);
    controller.updateWrenchGizmoDrag({ clientX: 280, clientY: 200 });
    const pivot = entity.getEntityNodeWorldPosition('arm');
    const rotation = entity.getEntityNodeWorldQuaternion('arm');
    const deltaRotation = rotation.clone().multiply(startRotation.clone().invert());
    if (kind === 'move') {
      const expected = new THREE.Vector3(.8, 0, 0).applyQuaternion(startRotation);
      assert.ok(pivot.clone().sub(startPivot).distanceTo(expected) < 1e-7);
      assert.ok(rotation.angleTo(startRotation) < 1e-7);
    } else {
      assert.ok(pivot.distanceTo(startPivot) < 1e-7, 'rotation fixes the component pivot, not its COM');
      assert.ok(rotation.angleTo(startRotation) > .1);
    }
    assert.deepEqual(entity.rootGroup.matrixWorld.elements, rootStart.elements, 'the parent does not move');
    assert.deepEqual(requireValue(entity.getEntityNode(siblingId)).group.matrixWorld.elements, siblingStart.elements,
      'the sibling does not move');
    entity.blocks.forEach((block, index) => {
      const selected = ['arm', 'hand'].includes(block.entityId || 'root');
      const expected = selected ? starts[index].clone().sub(startPivot).applyQuaternion(deltaRotation).add(pivot) : starts[index];
      assert.ok(entity.getBlockWorldCenter(block).distanceTo(expected) < 1e-7);
    });
    controller.releaseWrenchGizmoDrag();
    entity.rebuildEntityHierarchy();
    entity.stopAllNodeScripts();
    assert.ok(entity.getEntityNodeWorldPosition('arm').distanceTo(pivot) < 1e-7, 'Stop/rebuild retains the edited placement');
    assert.ok(entity.getEntityNodeWorldQuaternion('arm').angleTo(rotation) < 1e-7);
    assert.equal(saves, 1, 'a completed component edit is saved once');
  });
}

for (const rootType of ['dynamic', 'kinematic']) test(`grabbing a dynamic child lifts the entire ${rootType} entity and restores body types`, async t => {
  const entity = await makeContraptionWithChildren();
  t.after(() => entity.dispose());
  entity.stopAllNodeScripts();
  entity.setNodeBodyType('root', rootType);
  entity.setNodeBodyType('arm', 'dynamic');
  const camera = new THREE.PerspectiveCamera(60, 1, .1, 1000);
  const pivot = entity.getEntityNodeWorldPosition('hand');
  camera.position.copy(pivot).add(new THREE.Vector3(0, 0, 5));
  camera.lookAt(pivot);
  camera.updateMatrixWorld(true);
  const controller = makeWrenchGizmoController(entity, { contraptions: [entity] }, camera);
  controller.hoveredContraptionHit = { contraption: entity, entityId: 'hand', point: pivot };
  const starts = entity.blocks.map(block => entity.getBlockWorldCenter(block));
  assert.equal(controller.startWrenchGrab(), true);
  assert.equal(controller.wrenchGrab.bodyId, 'root');
  assert.equal(entity.getNodeBodyType('root'), 'dynamic');
  assert.equal(entity.getNodeDefaultBodyConfig('root')!.bodyType, rootType);
  assert.equal(entity.getNodeBodyType('arm'), 'kinematic', 'the child follows the held root instead of simulating separately');
  assert.equal(entity.getNodeDefaultBodyConfig('arm')!.bodyType, 'dynamic', 'temporary grab types do not become authored defaults');
  const delta = new THREE.Vector3(1, 2, -1);
  entity.position.add(delta);
  entity.syncAllBodyTransforms();
  entity.syncKinematicBodies(0);
  entity.blocks.forEach((block, index) => {
    assert.ok(entity.getBlockWorldCenter(block).distanceTo(starts[index].clone().add(delta)) < 1e-7);
  });
  controller.releaseWrenchGrab();
  assert.equal(entity.getNodeBodyType('root'), rootType);
  assert.equal(entity.getNodeBodyType('arm'), 'dynamic');
  assert.equal(entity.getNodeBodyType('hand'), 'kinematic');
  entity.blocks.forEach((block, index) => {
    assert.ok(entity.getBlockWorldCenter(block).distanceTo(starts[index].clone().add(delta)) < 1e-7);
  });
});

test('Wrench grab does not push a target that is closer than 1.5 metres', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);

  const hitPoint = entity.position.clone();
  const eye = hitPoint.clone().add(new THREE.Vector3(0, 0, -0.75));
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(hitPoint);

  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = { contraption: entity, entityId: 'root', point: hitPoint };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };

  entity.stopAllNodeScripts();
  controller.handleLeftClick();
  assert.ok(Math.abs(controller.wrenchGrab.targetDistance - 0.75) < 1e-9);

  controller.update(1 / 60);
  assert.ok(entity.velocity.length() < 1e-9, 'grabbing a close stationary point must not kick it away');
});

test('Wrench grab follows the bent aiming ray without an initial sideways push', async () => {
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub({}), null, null);
  const entity = await makeContraptionWithChildren();
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(TORUS_SPAWN_X, 18, TORUS_SPAWN_Z);
  const hitPoint = eye.clone().add(new THREE.Vector3(4, 0, 6));
  entity.position.copy(hitPoint);
  entity.updateTransform();

  const eyeBent = bendPoint(eye.x, eye.y, eye.z);
  const hitBent = bendPoint(hitPoint.x, hitPoint.y, hitPoint.z);
  const bentDirection = hitBent.clone().sub(eyeBent).normalize();
  const flatDirection = unbendDirection(
    eye.x,
    eye.y,
    eye.z,
    bentDirection,
    new THREE.Vector3()
  ).normalize();
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), flatDirection);

  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: hitPoint,
    distance: eyeBent.distanceTo(hitBent)
  };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };

  entity.stopAllNodeScripts();
  controller.handleLeftClick();
  controller.update(1 / 60);

  assert.ok(entity.velocity.length() < 1e-6, 'an unchanged bent-space grab target must remain stationary');
});

test('Wrench grab holds a stationary target without pushing and follows player motion', () => {
  const scene = new THREE.Scene();
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    2,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0 }
  );
  entity.useGravity = false;
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(entity.position);
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: entity.position.clone()
  };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };
  entity.stopAllNodeScripts();
  controller.handleLeftClick();

  const originalPosition = entity.position.clone();
  for (let frame = 0; frame < 120; frame++) {
    controller.update(1 / 60);
    entityPhysics.update(entity, 1 / 60);
  }
  assert.ok(entity.position.distanceTo(originalPosition) < 0.01, 'an unchanged grab target must not push the body away');

  eye.x = 2;
  for (let frame = 0; frame < 90; frame++) {
    controller.update(1 / 60);
    entityPhysics.update(entity, 1 / 60);
  }
  assert.ok(entity.position.x > 1.5, `the grabbed point must follow player motion, x=${entity.position.x}`);
  assert.ok(Math.abs(entity.position.z - originalPosition.z) < 0.2, 'following sideways must not become a forward push');
});

test('Wrench grab approaches a moved target without rapid overshoot oscillation', () => {
  const scene = new THREE.Scene();
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    22,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0 }
  );
  entity.useGravity = false;
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(entity.position);
  const controller: any = Object.create(PlayerController.prototype);
  Object.assign(controller, {
    activeTool: SpecialTool.WRENCH,
    contraptions: manager,
    hoveredContraption: entity,
    hoveredContraptionHit: {
      contraption: entity,
      entityId: 'root',
      point: entity.position.clone()
    },
    sound: { playWrenchClick() { } },
    ui: { showToast() { } },
    camera,
    physics: {
      update() { },
      getEyePosition() { return eye.clone(); },
      position: eye,
      velocity: new THREE.Vector3()
    },
    updateCameraPosition() { }
  });
  entity.stopAllNodeScripts();
  controller.handleLeftClick();
  eye.x = 4;

  let peakSpeed = 0;
  let previousSign = 1;
  let crossings = 0;
  for (let frame = 0; frame < 100; frame++) {
    controller.update(1 / 20);
    entityPhysics.update(entity, 1 / 20);
    peakSpeed = Math.max(peakSpeed, entity.velocity.length());
    const anchor = entity.entityLocalToWorld('root', controller.wrenchGrab.localPoint.clone());
    const error = controller.wrenchGrab.lastTargetPosition.x - anchor.x;
    const sign = Math.abs(error) < 0.01 ? previousSign : Math.sign(error);
    if (sign !== previousSign) crossings++;
    previousSign = sign;
  }

  const finalAnchor = entity.entityLocalToWorld('root', controller.wrenchGrab.localPoint.clone());
  assert.ok(peakSpeed <= 14.01, `grab speed should be bounded, peak=${peakSpeed}`);
  assert.ok(crossings <= 1, `grab should not repeatedly cross the target, crossings=${crossings}`);
  assert.ok(
    finalAnchor.distanceTo(controller.wrenchGrab.lastTargetPosition) < 0.03,
    'grabbed point should settle at the moved target'
  );
});

test('Wrench grab compensates entity gravity without vertical snapping', () => {
  const scene = new THREE.Scene();
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    23,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 4, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0 }
  );
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(0, 5, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(entity.position);
  const controller: any = Object.create(PlayerController.prototype);
  Object.assign(controller, {
    activeTool: SpecialTool.WRENCH,
    contraptions: manager,
    hoveredContraption: entity,
    hoveredContraptionHit: {
      contraption: entity,
      entityId: 'root',
      point: entity.position.clone()
    },
    sound: { playWrenchClick() { } },
    ui: { showToast() { } },
    camera,
    physics: {
      update() { },
      getEyePosition() { return eye.clone(); },
      position: eye,
      velocity: new THREE.Vector3()
    },
    updateCameraPosition() { }
  });
  entity.stopAllNodeScripts();
  controller.handleLeftClick();
  const initialAnchor = entity.entityLocalToWorld('root', controller.wrenchGrab.localPoint.clone());
  let minY = initialAnchor.y;
  let maxY = initialAnchor.y;

  for (let frame = 0; frame < 120; frame++) {
    controller.update(1 / 20);
    entityPhysics.update(entity, 1 / 20);
    const anchor = entity.entityLocalToWorld('root', controller.wrenchGrab.localPoint.clone());
    minY = Math.min(minY, anchor.y);
    maxY = Math.max(maxY, anchor.y);
  }

  const finalAnchor = entity.entityLocalToWorld('root', controller.wrenchGrab.localPoint.clone());
  assert.ok(maxY - minY < 0.08, `held body should not bounce vertically, range=${maxY - minY}`);
  const finalDrift = finalAnchor.distanceTo(initialAnchor);
  assert.ok(finalDrift < 0.04, `gravity-compensated grab should hold its point, drift=${finalDrift}`);
});

test('Wrench grab is mass independent for extremely heavy entities', () => {
  const scene = new THREE.Scene();
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    3,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0 }
  );
  entity.useGravity = false;
  entity.setNodeBodyMass('root', 1_000_000_000);
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(entity.position);
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: entity.position.clone()
  };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };
  entity.stopAllNodeScripts();
  controller.handleLeftClick();

  eye.x = 3;
  for (let frame = 0; frame < 45; frame++) {
    controller.update(1 / 60);
    entityPhysics.update(entity, 1 / 60);
  }

  assert.equal(entity.getNodeBodyMass('root'), 1_000_000_000);
  assert.ok(entity.position.x > 2.5, `a billion-kilogram entity must follow the grab target, x=${entity.position.x}`);
});

test('Wrench grab disables collision allowing smooth transport through terrain', () => {
  const wallX = 3;
  const world = {
    getBlock: (x: number) => x === wallX ? BlockTypes.COLOR_BLOCK : BlockTypes.AIR,
    raycast: (origin: { x: number; y: number; z: number }, direction: { x: number; y: number; z: number }, maxDistance = 100) => {
      if (!(direction.x > 0) || origin.x >= wallX) return { hit: false as const };
      const distance = (wallX - origin.x) / direction.x;
      return distance <= maxDistance
        ? { hit: true as const, distance, normal: { x: -1, y: 0, z: 0 } }
        : { hit: false as const };
    },
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    4,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0, restitution: 0 }
  );
  entity.useGravity = false;
  manager.registerContraption(entity);

  const eye = new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(entity.position);
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = entity;
  controller.hoveredContraptionHit = {
    contraption: entity,
    entityId: 'root',
    point: entity.position.clone()
  };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };
  entity.stopAllNodeScripts();
  controller.handleLeftClick();

  assert.equal(entity.isCollisionSimulationEnabled(), false, 'collision is disabled during grab');

  eye.x = 8;
  for (let frame = 0; frame < 120; frame++) {
    controller.update(1 / 60);
    entityPhysics.update(entity, 1 / 60);
  }

  assert.ok(entity.position.x > 3, `with collision disabled during grab, entity passes freely, x=${entity.position.x}`);
  controller.releaseWrenchGrab();
  assert.equal(entity.isCollisionSimulationEnabled(), true, 'releasing grab restores collision');
});

test('ContraptionPhysics constrainWrenchVelocity constrains velocity when collision is enabled', () => {
  const wallX = 3;
  const world = {
    getBlock: (x: number) => x === wallX ? BlockTypes.COLOR_BLOCK : BlockTypes.AIR,
    raycast: (origin: { x: number; y: number; z: number }, direction: { x: number; y: number; z: number }, maxDistance = 100) => {
      if (!(direction.x > 0) || origin.x >= wallX) return { hit: false as const };
      const distance = (wallX - origin.x) / direction.x;
      return distance <= maxDistance
        ? { hit: true as const, distance, normal: { x: -1, y: 0, z: 0 } }
        : { hit: false as const };
    },
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const entity = new Contraption(
    4,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(1.95, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0, restitution: 0 }
  );
  manager.registerContraption(entity);
  entity.setCollisionSimulationEnabled(true);
  const body = entity.getRigidBody('root');
  const constrained = entityPhysics.constrainWrenchVelocity(
    entity,
    requireValue(body),
    new THREE.Vector3(5, 0, 0),
    1 / 60
  );
  assert.ok(constrained.velocity.x < 5, `velocity towards wall must be constrained when collision enabled, vx=${constrained.velocity.x}`);
  assert.ok(constrained.normals.length > 0, 'contact normals must be reported');
});

test('Wrench carries past a stopped entity without snapping, locking or merging', () => {
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const scene = new THREE.Scene();
  const manager = new ContraptionManager(scene, worldStub(world), null, null);
  const entityPhysics = new ContraptionPhysics(world as any);
  manager.setPhysics(entityPhysics);
  const grabbed = new Contraption(
    5,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 0, -5),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0, restitution: 0 }
  );
  grabbed.useGravity = false;
  const obstacle = new Contraption(
    6,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(3, 0, -5),
    scene,
    { bodyType: 'kinematic', friction: 0, restitution: 0 }
  );
  manager.registerContraption(grabbed);
  manager.registerContraption(obstacle);
  obstacle.stopAllNodeScripts();

  const eye = new THREE.Vector3(0, 0, 0);
  const camera = new THREE.PerspectiveCamera();
  camera.position.copy(eye);
  camera.lookAt(grabbed.position);
  const controller = Object.create(PlayerController.prototype);
  controller.activeTool = SpecialTool.WRENCH;
  controller.contraptions = manager;
  controller.hoveredContraption = grabbed;
  controller.hoveredContraptionHit = {
    contraption: grabbed,
    entityId: 'root',
    point: grabbed.position.clone()
  };
  controller.sound = { playWrenchClick() { } };
  controller.ui = { showToast() { } };
  controller.camera = camera;
  controller.physics = {
    update() { },
    getEyePosition() { return eye.clone(); },
    position: eye,
    velocity: new THREE.Vector3()
  };
  controller.updateCameraPosition = () => { };
  grabbed.stopAllNodeScripts();
  controller.handleLeftClick();

  assert.equal(grabbed.isCollisionSimulationEnabled(), false, 'collision is disabled on grabbed entity');

  eye.x = 8;
  for (let frame = 0; frame < 120; frame++) {
    controller.update(1 / 60);
    manager.update(1 / 60, null);
    assert.equal(controller.wrenchGrab?.active, true, 'nearby faces must not lock the held entity');
  }

  assert.ok(grabbed.position.x > 3, `with collision disabled during grab, grabbed entity passes smoothly, x=${grabbed.position.x}`);
  assert.equal(manager.contraptions.length, 2, 'carrying cannot install or merge entities');
  assert.equal(grabbed.entityNodes.size, 1);
  assert.equal(obstacle.entityNodes.size, 1);
  controller.releaseWrenchGrab();
  assert.equal(grabbed.isCollisionSimulationEnabled(), true, 'releasing grab restores collision');
  assert.equal(obstacle.position.x, 3.5, 'a kinematic obstacle must remain fixed');
});

test('Wrench can pull apart rotated entity boxes whose broadphase bounds overlap', () => {
  const world = {
    getBlock: () => BlockTypes.AIR,
    raycast: () => ({ hit: false as const }),
    raycastMicro: () => ({ hit: false as const }),
    microVoxels: { get: () => null }
  };
  const physics = new ContraptionPhysics(world as any);
  const scene = new THREE.Scene();
  const grabbed = new Contraption(
    7,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(0, 10, 0),
    scene,
    { rootComponentId: 'root', bodyType: 'dynamic', friction: 0, restitution: 0 }
  );
  const obstacle = new Contraption(
    8,
    [{ localX: 0, localY: 0, localZ: 0, block: BlockTypes.COLOR_BLOCK }],
    new THREE.Vector3(-0.6, 9.4, -0.3),
    scene,
    { bodyType: 'kinematic', friction: 0, restitution: 0 }
  );
  obstacle.quaternion.setFromEuler(new THREE.Euler(0, 0, 0.9));
  obstacle.updateTransform();

  // Settle the initial overlap to the normal one-millimetre contact slop. The
  // rotated obstacle's world AABB still contains empty corners around that
  // contact, which used to make the wrench preflight return zero velocity.
  physics.resolveContraptionPairs([grabbed, obstacle]);
  const outwardVelocity = grabbed.position.clone()
    .sub(obstacle.position)
    .normalize()
    .multiplyScalar(10);
  const constrained = physics.constrainWrenchVelocity(
    grabbed,
    requireValue(grabbed.getRigidBody('root')),
    outwardVelocity,
    1 / 60,
    [grabbed, obstacle]
  );

  assert.ok(
    constrained.velocity.dot(outwardVelocity) > outwardVelocity.lengthSq() * 0.99,
    `a separating wrench drive must survive rotated-box preflight, velocity=${constrained.velocity.toArray()}`
  );
});

test('Wrench always resolves a component grab to the entity root', async () => {
  const entity = await makeContraptionWithChildren();
  const controller = Object.create(PlayerController.prototype);

  assert.equal(controller.getWrenchGrabBodyId(entity, 'hand'), 'root');
  entity.setNodeBodyType('arm', 'dynamic');
  assert.equal(controller.getWrenchGrabBodyId(entity, 'hand'), 'root');
  assert.equal(controller.getWrenchGrabBodyId(entity, 'arm'), 'root');
  entity.setNodeBodyType('root', 'kinematic');
  assert.equal(controller.getWrenchGrabBodyId(entity, 'hand'), 'root');
});

test('cycling inventory slots wraps around both directions', () => {
  const controller = Object.create(PlayerController.prototype);
  controller.inventorySlots = new Array(8).fill(null);
  controller.selectedInventoryIndex = 0;
  controller.ui = { showToast() { }, renderInventoryBar() { } };

  controller.cycleInventorySlot(1);
  assert.equal(controller.selectedInventoryIndex, 1);
  controller.cycleInventorySlot(1);
  assert.equal(controller.selectedInventoryIndex, 2);
  controller.cycleInventorySlot(-1);
  assert.equal(controller.selectedInventoryIndex, 1);
  controller.cycleInventorySlot(-1);
  assert.equal(controller.selectedInventoryIndex, 0);
});

test('Shift+click on entity micro-blocks toggles and multi-selects without selecting whole entity', async () => {
  const scene = new THREE.Scene();
  const worldMock = {
    setBlock() { },
    setMicroBlock() { },
    worldToChunkCoords() { return { cx: 0, cz: 0 }; },
    getChunk() { return { isDirty: false }; },
    dirtyChunks: new Set<import('@entropydrop/space-engine/voxel/Chunk.ts').Chunk>()
  };
  const manager = new ContraptionManager(scene, worldStub(worldMock), null, null);
  const entity = await makeContraptionWithChildren();
  entity.stopAllNodeScripts(); // stopped state
  manager.registerContraption(entity);

  const blockA = entity.blocks[0];
  const blockB = entity.blocks[1] || { localX: 1, localY: 0, localZ: 0, size: 0.125, color: 0xff0000, entityId: 'root' };
  if (!entity.blocks[1]) entity.blocks.push(blockB);

  const controller = Object.create(PlayerController.prototype);
  controller.contraptions = manager;
  controller.world = worldMock;
  controller.ui = { showToast() { } };
  controller.selectedSubtree = null;
  controller.selectedBlockSelection = null;
  controller.selectorLevel = null;
  controller.selectorRange = null;
  controller.performBasicAction = PlayerController.prototype.performBasicAction.bind(controller);
  controller.canEditEntityInternals = PlayerController.prototype.canEditEntityInternals.bind(controller);
  controller.selectorOnEntityClick = PlayerController.prototype.selectorOnEntityClick.bind(controller);

  // 1. Shift+click first block: adds blockA to selection
  controller.selectorOnEntityClick({
    contraption: entity,
    entityId: 'root',
    block: blockA,
    point: new THREE.Vector3(0, 0, 0)
  }, { shiftKey: true });

  assert.equal(controller.selectedSubtree, null, 'must not select entire subtree');
  assert.ok(controller.selectedBlockSelection, 'must create selectedBlockSelection');
  assert.equal(controller.selectedBlockSelection.blocks.length, 1);
  assert.equal(controller.selectedBlockSelection.blocks[0], blockA);

  // 2. Shift+click second block: appends blockB to selection (multi-select)
  controller.selectorOnEntityClick({
    contraption: entity,
    entityId: 'root',
    block: blockB,
    point: new THREE.Vector3(1, 0, 0)
  }, { shiftKey: true });

  assert.equal(controller.selectedBlockSelection.blocks.length, 2);
  assert.ok(controller.selectedBlockSelection.blocks.includes(blockA));
  assert.ok(controller.selectedBlockSelection.blocks.includes(blockB));

  // 3. Shift+click first block again: toggles blockA out of selection
  controller.selectorOnEntityClick({
    contraption: entity,
    entityId: 'root',
    block: blockA,
    point: new THREE.Vector3(0, 0, 0)
  }, { shiftKey: true });

  assert.equal(controller.selectedBlockSelection.blocks.length, 1);
  assert.equal(controller.selectedBlockSelection.blocks[0], blockB);
});

test('handleWheel does not switch tools/hotbar, but cycles Hammer inventory or Brush palette', () => {
  let cycledColors: number[] = [];
  let cycledHotbars: number[] = [];
  const mockUi = {
    showToast() { },
    renderInventoryBar() { },
    cycleColor(dir: number) { cycledColors.push(dir); },
    cycleHotbar(dir: number) { cycledHotbars.push(dir); }
  };

  const controller = Object.create(PlayerController.prototype);
  controller.isLocked = true;
  controller.inventorySlots = new Array(8).fill(null);
  controller.selectedInventoryIndex = 0;
  controller.ui = mockUi;
  controller.handleWheel = PlayerController.prototype.handleWheel.bind(controller);
  controller.cycleInventorySlot = PlayerController.prototype.cycleInventorySlot.bind(controller);

  // 1. SELECTOR tool: wheel does nothing (no hotbar cycling, no color cycling)
  controller.activeTool = SpecialTool.SELECTOR;
  controller.handleWheel({ deltaY: 100 });
  assert.equal(controller.activeTool, SpecialTool.SELECTOR);
  assert.equal(cycledHotbars.length, 0, 'must not cycle hotbar on wheel');
  assert.equal(cycledColors.length, 0);

  // 2. HAMMER tool: wheel cycles inventory slot
  controller.activeTool = SpecialTool.HAMMER;
  controller.handleWheel({ deltaY: 100 });
  assert.equal(controller.selectedInventoryIndex, 1);
  controller.handleWheel({ deltaY: -100 });
  assert.equal(controller.selectedInventoryIndex, 0);
  assert.equal(cycledHotbars.length, 0, 'must not cycle hotbar on Hammer wheel');

  // 3. BRUSH tool: wheel cycles palette colors
  controller.activeTool = SpecialTool.BRUSH;
  controller.handleWheel({ deltaY: 100 });
  assert.deepEqual(cycledColors, [1]);
  controller.handleWheel({ deltaY: -100 });
  assert.deepEqual(cycledColors, [1, -1]);
  assert.equal(cycledHotbars.length, 0, 'must not cycle hotbar on Brush wheel');

  // 4. Shift+Wheel on non-Hammer tool cycles palette colors
  controller.activeTool = SpecialTool.SHOVEL;
  controller.handleWheel({ deltaY: 100, shiftKey: true });
  assert.deepEqual(cycledColors, [1, -1, 1]);
  assert.equal(cycledHotbars.length, 0, 'must not cycle hotbar on Shift+Wheel');

  // 5. When not pointer locked, wheel does nothing
  controller.isLocked = false;
  controller.activeTool = SpecialTool.HAMMER;
  controller.handleWheel({ deltaY: 100 });
  assert.equal(controller.selectedInventoryIndex, 0, 'must not cycle when not locked');
});
