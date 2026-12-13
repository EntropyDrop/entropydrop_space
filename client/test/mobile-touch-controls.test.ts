import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readClientStyleCss } from './style-css.ts';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as THREE from 'three';
import { bendPointForView } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { emissiveVoxelMaterialId, metalVoxelMaterialId } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { checkSpaceDevice, SpaceEntryError } from '../src/bootstrap/SpaceEntryAuth.ts';
import {
  canRequestLandscapeOrientationLock,
  clampAdaptiveJoystickCenter,
  computeJoystickAxes,
  extractEntityInputCodes,
  formatInputCodeLabel,
  isPortraitViewport,
  isTouchCapableDevice,
  normalizeSavedJoystickPosition,
  readStoredJoystickPosition,
  requestLandscapeOrientationLock,
  requiresLandscapeOrientation,
  resolveSavedJoystickCenter,
  resolveTouchControlsActive,
  saveJoystickPosition,
  TOUCH_GIZMO_PICK_SCALE,
} from '../src/engine/controls/MobileInput.ts';
import { homePageUrl } from '../src/bootstrap/SpaceSiteLinks.ts';
import { PlayerController, SpecialTool } from '../src/engine/controls/PlayerController.ts';
import { TransformGizmo } from '../src/engine/render/TransformGizmo.ts';
import {
  MOBILE_CODE_EDITOR_NOTICE,
  MOBILE_TUTORIAL_NOTICE,
  spaceUiStore,
  SpaceUiStore,
} from '../src/ui/react/store/SpaceUiStore.ts';

const componentsUrl = new URL('../src/ui/react/components/', import.meta.url).href;
const tsxHook = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('?raw')) {
      return { format: 'module', shortCircuit: true, source: 'export default "";' };
    }
    if (!url.startsWith(componentsUrl) || !url.endsWith('.tsx')) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext }
      }).outputText
    };
  }
});
const { TouchControls, MobileTopRightControls, LandscapeOrientationGate } = await import(new URL('../src/ui/react/components/TouchControls.tsx', import.meta.url).href);
const { Hud } = await import(new URL('../src/ui/react/components/Hud.tsx', import.meta.url).href);
const { PauseScreen } = await import(new URL('../src/ui/react/components/SimpleModals.tsx', import.meta.url).href);
const { InventoryModal } = await import(new URL('../src/ui/react/components/InventoryModal.tsx', import.meta.url).href);
const { CodeEditorModal } = await import(new URL('../src/ui/react/components/EditorModal.tsx', import.meta.url).href);
const { EntityContextMenu } = await import(new URL('../src/ui/react/components/EntityMenus.tsx', import.meta.url).href);
tsxHook.deregister();

test('checkSpaceDevice allows WebGPU mobile devices without pointer lock and blocks missing WebGPU', () => {
  assert.doesNotThrow(() => {
    checkSpaceDevice({ hasWebGpu: true, overviewUrl: 'https://entropydrop.com/space/intro' });
  });

  assert.throws(
    () => checkSpaceDevice({ hasWebGpu: false, overviewUrl: 'https://entropydrop.com/space/intro' }),
    (error: unknown) => error instanceof SpaceEntryError
      && error.code === 'BROWSER_UNSUPPORTED'
      && /WebGPU/i.test(error.message),
  );
});

test('touch device detection and preference resolution handle phones, iPadOS, and desktop overrides', () => {
  assert.equal(
    isTouchCapableDevice({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)',
      platform: 'iPhone',
      maxTouchPoints: 5,
      coarsePointer: true,
      screenWidth: 390,
      screenHeight: 844,
    }),
    true,
  );
  assert.equal(
    isTouchCapableDevice({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 5,
      coarsePointer: false,
      screenWidth: 1180,
      screenHeight: 820,
    }),
    true,
  );
  assert.equal(
    isTouchCapableDevice({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
      platform: 'MacIntel',
      maxTouchPoints: 0,
      coarsePointer: false,
      anyCoarsePointer: false,
      hoverNone: false,
      screenWidth: 1440,
      screenHeight: 900,
    }),
    false,
  );

  assert.equal(resolveTouchControlsActive('auto', false, false), false);
  assert.equal(resolveTouchControlsActive('auto', false, true), true);
  assert.equal(resolveTouchControlsActive('on', false, false), true);
  assert.equal(resolveTouchControlsActive('off', true, true), false);
});

test('virtual joystick computes deadzone, directional booleans, and forward sprint', () => {
  const idle = computeJoystickAxes(4, -5, 44);
  assert.equal(idle.forward, false);
  assert.equal(idle.backward, false);
  assert.equal(idle.left, false);
  assert.equal(idle.right, false);
  assert.equal(idle.sprint, false);

  const forwardWalk = computeJoystickAxes(0, -24, 44);
  assert.equal(forwardWalk.forward, true);
  assert.equal(forwardWalk.sprint, false);

  const forwardSprint = computeJoystickAxes(4, -60, 44);
  assert.equal(forwardSprint.forward, true);
  assert.equal(forwardSprint.sprint, true);
  assert.ok(forwardSprint.magnitude <= 1.0001);

  const backRight = computeJoystickAxes(32, 32, 44);
  assert.equal(backRight.backward, true);
  assert.equal(backRight.right, true);
  assert.equal(backRight.sprint, false);
});

test('extractEntityInputCodes discovers custom vehicle keys while skipping reserved and base keys', () => {
  const scripts = new Map<string, string>([
    ['root', `
      if (ctx.input.down('KeyW')) {}
      if (ctx.input.pressed('Space')) {}
      if (ctx.input.down('KeyQ')) {}
      if (ctx.input.released('KeyE')) {}
      if (ctx.input.pressed('KeyB')) {}
      if (ctx.input.down('ArrowUp')) {}
      if (ctx.input.down('KeyQ')) {}
    `],
  ]);
  const contraption = {
    entityNodes: new Map([['root', { id: 'root' }]]),
    getNodeScript: (id: string) => scripts.get(id),
  };

  assert.deepEqual(extractEntityInputCodes(contraption), ['KeyQ', 'KeyE', 'ArrowUp']);
  assert.equal(formatInputCodeLabel('KeyQ'), 'Q');
  assert.equal(formatInputCodeLabel('ArrowUp'), 'Up');
});

test('PlayerController virtual touch lock, look, joystick, fly toggle, and vehicle inputs work without Pointer Lock', async t => {
  const originalDocument = globalThis.document;
  globalThis.document = { body: {} } as any;
  t.after(() => { globalThis.document = originalDocument; });
  const controller = Object.create(PlayerController.prototype);
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
  controller.camera = camera;
  controller._cameraSession = {
    pitch: 0,
    yaw: 0,
    updateCameraRotation() {
      camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
    },
    zoomThirdPerson() {},
  };
  controller.physics = {
    isFlying: false,
    isOnGround: true,
    isCrouching: false,
    isSprinting: false,
    ridingContraption: null,
    ridingBodyId: null,
    velocity: new THREE.Vector3(1, 2, 3),
    resetJumpState() {},
  };
  controller.keys = {
    forward: false,
    backward: false,
    left: false,
    right: false,
    jump: false,
    jumpPressed: false,
    crouch: false,
    sprint: false,
  };
  controller.movementModifiers = new Set();
  controller.virtualJoystickDirections = { forward: false, backward: false, left: false, right: false, sprint: false };
  controller.sceneTouchPointers = new Map();
  controller.touchLookSensitivity = 0.005;
  controller.touchMode = true;
  controller.isLocked = false;
  controller.pointerLockDesired = false;
  controller.sound = { init() {} };
  let stoppedNav = false;
  controller.navigationSystem = {
    isNavigating: true,
    stopNavigation() { stoppedNav = true; this.isNavigating = false; },
  };
  const lockEvents: boolean[] = [];
  controller.ui = {
    setPointerLocked(locked: boolean) { lockEvents.push(locked); },
    showToast() {},
    refresh() {},
  };
  const entityDown = new Set<string>();
  const entityPressed = new Set<string>();
  const entityReleased = new Set<string>();
  controller._toolSession = {
    activeTool: SpecialTool.SHOVEL,
    recordEntityKeyDown(code: string) {
      if (!entityDown.has(code)) entityPressed.add(code);
      entityDown.add(code);
      return true;
    },
    recordEntityKeyUp(code: string) {
      if (entityDown.delete(code)) entityReleased.add(code);
      return true;
    },
    resetEntityInputState() {
      entityDown.clear();
      entityPressed.clear();
      entityReleased.clear();
    },
  };

  assert.equal(await controller.requestLock(), true);
  assert.equal(controller.isLocked, true);
  assert.deepEqual(lockEvents, [true]);

  controller.applyTouchLookDelta(100, -40);
  assert.ok(Math.abs(controller.yaw + 0.5) < 1e-6);
  assert.ok(Math.abs(controller.pitch - 0.2) < 1e-6);

  controller.setVirtualJoystick(computeJoystickAxes(0, -44, 44));
  assert.equal(stoppedNav, true);
  assert.equal(controller.keys.forward, true);
  assert.equal(controller.keys.sprint, true);
  assert.equal(entityDown.has('KeyW'), true);
  assert.equal(entityDown.has('ControlLeft'), true);

  controller.setVirtualKey('KeyQ', true);
  assert.equal(entityPressed.has('KeyQ'), true);
  controller.setVirtualKey('KeyQ', false);
  assert.equal(entityReleased.has('KeyQ'), true);

  assert.equal(controller.toggleFlyMode(), true);
  assert.equal(controller.physics.isFlying, true);

  controller.unlock();
  assert.equal(controller.isLocked, false);
  assert.equal(controller.keys.forward, false);
  assert.equal(entityDown.size, 0);
});

test('TransformGizmo widens pick tolerance when touch pick scale is supplied', () => {
  const gizmo = new TransformGizmo({ includeScale: false, includeRotate: false, name: 'TestTouchGizmo' });
  const origin = new THREE.Vector3(0, 20, 0);
  gizmo.setPose(origin, new THREE.Quaternion(), 1);
  const shaftBent = bendPointForView(0.5, 20, 0);
  const rayOrigin = shaftBent.clone().add(new THREE.Vector3(0, 0.08, 4));
  // Ray offset 0.08 m above the +X move shaft (beyond desktop radius 0.055 m, inside touch radius 0.1045 m).
  const slightlyOffRay = new THREE.Ray(rayOrigin, new THREE.Vector3(0, 0, -1));
  assert.equal(gizmo.pick(slightlyOffRay, 1), null);
  const touchHit = gizmo.pick(slightlyOffRay, TOUCH_GIZMO_PICK_SCALE);
  assert.equal(touchHit?.key, 'move-x');
  gizmo.dispose();
});

test('SpaceUiStore manages touch preference, mobile drawers, and resumes virtual lock when closing modals in touch mode', () => {
  const store = new SpaceUiStore();
  let lockCalls = 0;
  let unlockCalls = 0;
  store.setController({
    touchMode: true,
    touchControlsPreference: 'on',
    requestLock() { lockCalls++; return Promise.resolve(true); },
    unlock() { unlockCalls++; },
    setWorldPickingSuspended() {},
    setTouchControlsPreference(pref: 'auto' | 'on' | 'off') {
      store.setTouchControlsState(pref !== 'off', pref);
      return pref;
    },
  } as any);

  assert.equal(store.getSnapshot().touchMode, true);
  store.startGame(true);
  assert.equal(lockCalls, 1);

  store.setMobileToolDrawerOpen(true);
  assert.equal(store.getSnapshot().mobileToolDrawerOpen, true);
  store.setMobileMenuOpen(true);
  assert.equal(store.getSnapshot().mobileMenuOpen, true);
  assert.equal(store.getSnapshot().mobileToolDrawerOpen, false);

  store.toggleGlobalSettingsModal(true);
  assert.equal(store.getSnapshot().activeModal, 'settings');
  assert.equal(unlockCalls, 1);

  store.closeAllModals(false);
  assert.equal(store.getSnapshot().activeModal, null);
  assert.equal(lockCalls, 2, 'closing a modal in touch mode immediately restores virtual touch controls');

  store.setTouchControlsPreference('off');
  assert.equal(store.getSnapshot().touchMode, false);
  assert.equal(store.getSnapshot().touchControlsPreference, 'off');
});

test('TouchControls renders only joystick, LMB, RMB, and Space while MobileTopRightControls houses secondary actions', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    spaceUiStore.setTouchControlsState(prevSnapshot.touchMode, prevSnapshot.touchControlsPreference);
    if (!prevSnapshot.hasStarted) (spaceUiStore as any).patch({ hasStarted: false, activeModal: prevSnapshot.activeModal });
  });

  spaceUiStore.setTouchControlsState(true, 'on');
  spaceUiStore.startGame(false);
  const gameplayMarkup = renderToStaticMarkup(React.createElement(TouchControls));

  assert.match(gameplayMarkup, /id="touch-joystick"/);
  assert.match(gameplayMarkup, /id="touch-primary-action"/);
  assert.match(gameplayMarkup, /id="touch-secondary-action"/);
  assert.match(gameplayMarkup, /id="touch-jump-btn"/);
  assert.doesNotMatch(gameplayMarkup, /id="touch-fly-btn"/);
  assert.doesNotMatch(gameplayMarkup, /id="touch-crouch-btn"/);
  assert.doesNotMatch(gameplayMarkup, /Hold Sneak/);
  assert.doesNotMatch(gameplayMarkup, /id="touch-backpack-btn"/);
  assert.doesNotMatch(gameplayMarkup, /id="touch-perspective-btn"/);
  assert.doesNotMatch(gameplayMarkup, /id="touch-code-btn"/);

  const menuMarkup = renderToStaticMarkup(React.createElement(MobileTopRightControls));
  assert.match(menuMarkup, /id="touch-fly-btn"/);
  assert.doesNotMatch(menuMarkup, /id="touch-crouch-btn"/);
  assert.doesNotMatch(menuMarkup, /Hold Sneak/);
  assert.doesNotMatch(menuMarkup, /id="touch-descend-btn"/);
  assert.match(menuMarkup, /id="touch-backpack-btn"/);
  assert.match(menuMarkup, /id="touch-perspective-btn"/);
  assert.match(menuMarkup, /id="touch-tool-drawer-btn"/);
  assert.match(menuMarkup, /id="touch-drive-btn"/);
  assert.match(menuMarkup, /id="touch-code-btn"/);

  // Flying exposes Hold Down (descend) without any sneak button.
  (spaceUiStore as any).patch({
    controller: { setWorldPickingSuspended() {}, physics: { isFlying: true }, isDriving: false } as any,
  });
  const flyingMenuMarkup = renderToStaticMarkup(React.createElement(MobileTopRightControls));
  assert.match(flyingMenuMarkup, /id="touch-descend-btn"/);
  assert.doesNotMatch(flyingMenuMarkup, /Hold Sneak/);
  (spaceUiStore as any).patch({ controller: prevSnapshot.controller });
});

test('TouchControls renders contextual radio groups for Selector, Hammer, Brush, and Modeling selection while keeping simple tools minimal', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
      selectedHotbarIndex: prevSnapshot.selectedHotbarIndex,
      selector: prevSnapshot.selector,
      brushMicro: prevSnapshot.brushMicro,
      hammerMicro: prevSnapshot.hammerMicro,
      hammerPlacement: prevSnapshot.hammerPlacement,
      mobileToolDrawerOpen: prevSnapshot.mobileToolDrawerOpen,
      mobileMenuOpen: prevSnapshot.mobileMenuOpen,
    });
  });

  const indexOfTool = (tool: string) => prevSnapshot.hotbarSlots.findIndex(slot => slot.value === tool);

  spaceUiStore.setTouchControlsState(true, 'on');
  spaceUiStore.startGame(false);

  // Selector without selection: STD/MICRO radio group only, no shape/morph bar yet.
  (spaceUiStore as any).patch({
    controller: null,
    selectedHotbarIndex: indexOfTool(SpecialTool.SELECTOR),
    selector: { ...prevSnapshot.selector, micro: false, shape: 'box', hasSelection: false, canModify: false },
    mobileToolDrawerOpen: false,
    mobileMenuOpen: false,
  });
  const selectorIdle = renderToStaticMarkup(React.createElement(TouchControls));
  assert.doesNotMatch(selectorIdle, /id="touch-tool-toolbar"/, 'idle Selector leaves center viewport completely clear');
  assert.match(selectorIdle, /class="touch-right-cluster"[\s\S]*id="touch-grid-radio-group"[\s\S]*class="touch-primary-pad"/);
  assert.match(selectorIdle, /id="touch-grid-std"[^>]*aria-pressed="true"/);
  assert.match(selectorIdle, /id="touch-grid-micro"[^>]*aria-pressed="false"/);
  assert.doesNotMatch(selectorIdle, /id="touch-selector-shape-group"/);
  assert.doesNotMatch(selectorIdle, /id="touch-selector-morph-group"/);

  // Selector with active selection: shows shape radio group + rotate/clear morph controls.
  (spaceUiStore as any).patch({
    selector: { ...prevSnapshot.selector, micro: true, shape: 'cylinder', hasSelection: true, canModify: true },
  });
  const selectorActive = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(selectorActive, /id="touch-grid-std"[^>]*aria-pressed="false"/);
  assert.match(selectorActive, /id="touch-grid-micro"[^>]*aria-pressed="true"/);
  assert.match(selectorActive, /id="touch-selector-shape-group"/);
  assert.match(selectorActive, /id="touch-selector-shape-box"[^>]*aria-pressed="false"/);
  assert.match(selectorActive, /id="touch-selector-shape-cylinder"[^>]*aria-pressed="true"/);
  assert.match(selectorActive, /id="touch-selector-shape-sphere"/);
  assert.match(selectorActive, /id="touch-selector-shape-stairs"/);
  assert.match(selectorActive, /id="touch-selector-shape-line"/);
  assert.match(selectorActive, /id="touch-selector-rotate-y"/);
  assert.match(selectorActive, /id="touch-selector-rotate-x"/);
  assert.match(selectorActive, /id="touch-selector-confirm"/);
  assert.match(selectorActive, /id="touch-selector-clear"/);

  // Hammer idle (empty vs selected candidate in middle of STD/MICRO row) vs active pre-placement.
  (spaceUiStore as any).patch({
    selectedHotbarIndex: indexOfTool(SpecialTool.HAMMER),
    hammerMicro: true,
    selectedInventoryIndex: 0,
    hammerPlacement: { ...prevSnapshot.hammerPlacement, active: false },
  });
  const hammerIdleEmpty = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(hammerIdleEmpty, /id="touch-grid-micro"[^>]*aria-pressed="true"/);
  assert.match(hammerIdleEmpty, /id="touch-hammer-active-item-btn"[^>]*aria-label="No item selected, open backpack"/);
  assert.match(hammerIdleEmpty, /id="touch-hammer-rotate-group"/);
  assert.doesNotMatch(hammerIdleEmpty, /id="touch-hammer-candidates-bar"/);

  const prevController = spaceUiStore.getSnapshot().controller;
  (spaceUiStore as any).patch({
    controller: {
      ...(prevController || {}),
      inventories: {
        item: {
          items: [
            { kind: 'entity', name: 'Rover', blockCount: 24 },
            null,
            { kind: 'blockset', name: 'Arch', blockCount: 16 },
          ],
          selected: 2,
        },
      },
      inventoryItemName: (_category: string, item: any, idx: number) => item?.name || `Item ${idx + 1}`,
    },
    selectedInventoryIndex: 2,
  });
  const hammerIdle = renderToStaticMarkup(React.createElement(TouchControls));
  const itemIdx = hammerIdle.indexOf('id="touch-hammer-active-item-group"');
  const rotateIdx = hammerIdle.indexOf('id="touch-hammer-rotate-group"');
  const rightClusterIdx = hammerIdle.indexOf('class="touch-right-cluster"');
  const gridIdx = hammerIdle.indexOf('id="touch-grid-radio-group"');
  const lmbIdx = hammerIdle.indexOf('id="touch-primary-action"');
  assert.ok(itemIdx >= 0 && rotateIdx > itemIdx, 'selected Hammer item appears alongside rotate controls');
  assert.ok(rightClusterIdx >= 0 && gridIdx > rightClusterIdx && lmbIdx > gridIdx, 'STD/MICRO sits above LMB inside the right cluster');
  assert.match(hammerIdle, /id="touch-hammer-active-item-btn"[^>]*aria-label="Selected item Slot 3: Arch, open backpack to choose another"/);
  assert.match(hammerIdle, /class="touch-hammer-item-name">Arch</);
  assert.doesNotMatch(hammerIdle, />Rover</, 'mobile Hammer row shows only the currently selected item');

  (spaceUiStore as any).patch({
    controller: prevController,
    hammerPlacement: { ...prevSnapshot.hammerPlacement, active: true, actionLabel: 'Attach' },
  });
  const hammerPlacing = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(hammerPlacing, /id="touch-grid-std"[^>]*aria-disabled="true"/);
  assert.match(hammerPlacing, /id="touch-hammer-active-item-btn"[^>]*aria-disabled="true"/);
  assert.doesNotMatch(hammerPlacing, /id="touch-hammer-rotate-group"/);
  assert.match(hammerPlacing, /id="touch-primary-action"[^>]*aria-label="LMB: Attach"/);

  // Brush renders STD/MICRO radio group + active color & material indicator.
  (spaceUiStore as any).patch({
    selectedHotbarIndex: indexOfTool(SpecialTool.BRUSH),
    brushMicro: true,
    selectedColor: 0x38bdf8,
    selectedMaterialId: metalVoxelMaterialId(70),
    hammerPlacement: { ...prevSnapshot.hammerPlacement, active: false },
  });
  const brushMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(brushMarkup, /id="touch-grid-micro"[^>]*aria-pressed="true"/);
  assert.match(brushMarkup, /id="touch-active-color-btn"/);
  assert.match(brushMarkup, /#38BDF8/);
  assert.match(brushMarkup, /Metal 70%/);

  // Shovel and Spoon render the active color & material indicator without extra grid toggles.
  (spaceUiStore as any).patch({
    selectedHotbarIndex: indexOfTool(SpecialTool.SHOVEL),
    selectedColor: 0xf2a93b,
    selectedMaterialId: emissiveVoxelMaterialId(80),
  });
  const shovelMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(shovelMarkup, /id="touch-active-color-btn"/);
  assert.match(shovelMarkup, /Glow 80%/);
  assert.match(shovelMarkup, /#F2A93B/);
  assert.doesNotMatch(shovelMarkup, /id="touch-grid-radio-group"/);

  (spaceUiStore as any).patch({
    selectedHotbarIndex: indexOfTool(SpecialTool.SPOON),
    selectedMaterialId: 41, // 40% translucent (materialId = transparency + 1)
  });
  const spoonMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(spoonMarkup, /id="touch-active-color-btn"/);
  assert.match(spoonMarkup, /Trans 40%/);
  assert.doesNotMatch(spoonMarkup, /id="touch-grid-radio-group"/);

  // Modeling shows selection toolbar only when a decoration is selected.
  (spaceUiStore as any).patch({
    selectedHotbarIndex: indexOfTool(SpecialTool.MODELING),
    controller: null,
    selectedMaterialId: prevSnapshot.selectedMaterialId,
    selectedColor: prevSnapshot.selectedColor,
  });
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(TouchControls)), /id="touch-tool-toolbar"/);

  (spaceUiStore as any).patch({
    controller: {
      setWorldPickingSuspended() {},
      modeling: {
        isDragging: false,
        canUndo: true,
        canRedo: false,
        creationDimensions: null,
        getDisplaySelection: () => ({
          terrain: { x: 1, y: 2, z: 3 },
          decorationId: 'dec-1',
          value: { id: 'dec-1', position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] },
        }),
      },
    } as any,
  });
  const modelingSelected = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(modelingSelected, /id="touch-modeling-selection-group"/);
  assert.match(modelingSelected, /id="touch-modeling-props-btn"/);

  // Wrench keeps the gameplay screen clean with no extra toolbar.
  (spaceUiStore as any).patch({ selectedHotbarIndex: indexOfTool(SpecialTool.WRENCH), controller: null });
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(TouchControls)), /id="touch-tool-toolbar"/);
});

test('Touch button CSS enforces uniform invariant action button dimensions and clear hotbar spacing', () => {
  const css = readClientStyleCss();
  const hudTsx = readFileSync(new URL('../src/ui/react/components/Hud.tsx', import.meta.url), 'utf8');
  assert.match(css, /\.touch-primary-pad\s*\{[\s\S]*grid-template-columns:\s*repeat\(2,\s*var\(--touch-btn-w\)\)/);
  assert.match(css, /\.touch-action-primary,\s*\.touch-action-secondary\s*\{[\s\S]*inline-size:\s*var\(--touch-btn-w\)[\s\S]*min-block-size:\s*var\(--touch-btn-h\)/);
  assert.match(css, /\.touch-action-jump\s*\{[\s\S]*min-block-size:\s*var\(--touch-btn-h\)/);
  assert.match(css, /\.touch-radio-btn\[aria-pressed="true"\]/);
  assert.match(css, /\.touch-tool-toolbar-dock\s*\{[\s\S]*bottom:\s*calc\(88px \+ env\(safe-area-inset-bottom, 0px\)\)/);
  assert.match(css, /\.hud-bottom\s*\{[^}]*pointer-events:\s*none;/, '.hud-bottom must not swallow taps over landscape SPACE or joystick');
  assert.match(css, /\.hud-bottom-stack\s*>\s*\*\s*\{[^}]*pointer-events:\s*auto;/);
  assert.doesNotMatch(hudTsx, /slot-mode-badge/);
  assert.doesNotMatch(css, /\.slot-mode-badge/);
});

test('Scene touch tap triggers LMB without moving camera while touch drag moves camera without firing LMB', t => {
  const originalDocument = globalThis.document;
  const canvasTarget = { id: 'canvas-container', closest: () => null };
  globalThis.document = { body: {} } as any;
  t.after(() => { globalThis.document = originalDocument; });

  const controller: any = Object.create(PlayerController.prototype);
  const camera = new THREE.PerspectiveCamera(75, 1, 0.1, 1000);
  controller.camera = camera;
  controller._cameraSession = {
    pitch: 0,
    yaw: 0,
    perspective: 'first_person',
    updateCameraRotation() { camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ'); },
    zoomThirdPerson() {},
  };
  controller._toolSession = { activeTool: SpecialTool.SHOVEL };
  controller.touchMode = true;
  controller.observedTouchPointer = true;
  controller.touchMultiSelect = false;
  controller.isLocked = true;
  controller.worldPickingSuspended = false;
  controller.touchLookSensitivity = 0.005;
  controller.sceneTouchPointers = new Map();
  controller.touchPinchDistance = null;
  controller.touchGizmoPointerId = null;
  controller.touchGizmoKind = null;
  controller.sound = { init() {} };
  controller.ui = {
    hasAnyModalOpen: () => false,
    isEntityContextMenuOpen: () => false,
    getSnapshot: () => ({ selectorContextMenu: null }),
    refresh() {},
  };
  let leftClicks = 0;
  let lastPointerType: string | undefined;
  controller.updateAimRaycast = () => {};
  controller.refreshAimAfterPointerAction = () => {};
  controller.handleLeftClick = (event: any) => {
    leftClicks++;
    lastPointerType = event?.pointerType;
    return true;
  };
  let wrenchToggles = 0;
  controller.toggleWrenchGrab = () => {
    wrenchToggles++;
    return true;
  };

  const makePointer = (pointerId: number, clientX: number, clientY: number) => ({
    pointerId,
    pointerType: 'touch',
    clientX,
    clientY,
    target: canvasTarget,
    preventDefault() {},
  } as unknown as PointerEvent);

  // 1. Tap with small sub-threshold jitter (< 8px): keeps camera still and fires LMB on release.
  controller.handleSceneTouchPointerDown(makePointer(1, 200, 200));
  controller.handleSceneTouchPointerMove(makePointer(1, 204, 203));
  assert.equal(controller.yaw, 0);
  assert.equal(controller.pitch, 0);
  assert.equal(leftClicks, 0);
  controller.handleSceneTouchPointerEnd(makePointer(1, 204, 203), false);
  assert.equal(controller.yaw, 0);
  assert.equal(controller.pitch, 0);
  assert.equal(leftClicks, 1);
  assert.equal(lastPointerType, 'touch');

  // 2. Drag (>= 8px): moves camera look and does NOT fire LMB on release.
  controller.handleSceneTouchPointerDown(makePointer(2, 200, 200));
  controller.handleSceneTouchPointerMove(makePointer(2, 240, 180));
  assert.ok(controller.yaw < 0);
  assert.ok(controller.pitch > 0);
  controller.handleSceneTouchPointerEnd(makePointer(2, 240, 180), false);
  assert.equal(leftClicks, 1);

  // 3. Cancelled touch or 2-finger pinch never fires LMB.
  controller.handleSceneTouchPointerDown(makePointer(3, 100, 100));
  controller.handleSceneTouchPointerEnd(makePointer(3, 100, 100), true);
  assert.equal(leftClicks, 1);

  controller.handleSceneTouchPointerDown(makePointer(4, 100, 100));
  controller.handleSceneTouchPointerDown(makePointer(5, 220, 100));
  controller.handleSceneTouchPointerEnd(makePointer(4, 100, 100), false);
  controller.handleSceneTouchPointerEnd(makePointer(5, 220, 100), false);
  assert.equal(leftClicks, 1);

  // 4. Tap with Wrench toggles carry/drop just like the LMB touch button.
  controller._toolSession.activeTool = SpecialTool.WRENCH;
  controller.handleSceneTouchPointerDown(makePointer(6, 150, 150));
  controller.handleSceneTouchPointerEnd(makePointer(6, 150, 150), false);
  assert.equal(wrenchToggles, 1);
});

test('Selector confirm opens actions-only SelectorContextMenu while full RMB menu keeps Grid, Shape, and Rotate', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      selector: prevSnapshot.selector,
      selectorContextMenu: prevSnapshot.selectorContextMenu,
    });
  });

  (spaceUiStore as any).patch({
    controller: null,
    touchMode: true,
    selector: {
      ...prevSnapshot.selector,
      hasSelection: true,
      canModify: true,
      canAssemble: true,
      canAssembleKinematic: true,
      canCopy: true,
      canDelete: true,
      title: 'World Micro Box Selection',
      details: 'Box [2/2] · 4x4x4',
    },
  });

  spaceUiStore.showSelectorContextMenu({ actionsOnly: true });
  const actionsOnlyMarkup = renderToStaticMarkup(React.createElement(Hud));
  assert.match(actionsOnlyMarkup, /id="selector-context-menu"[^>]*is-actions-only/);
  assert.match(actionsOnlyMarkup, /SELECTOR ACTIONS/);
  assert.match(actionsOnlyMarkup, /Assemble/);
  assert.match(actionsOnlyMarkup, /Fill/);
  assert.match(actionsOnlyMarkup, /Delete/);
  assert.doesNotMatch(actionsOnlyMarkup, /selector-context-section-title">Grid</);
  assert.doesNotMatch(actionsOnlyMarkup, /selector-context-section-title">Shape</);
  assert.doesNotMatch(actionsOnlyMarkup, /selector-context-section-title">Rotate Selection</);

  spaceUiStore.showSelectorContextMenu();
  const fullMenuMarkup = renderToStaticMarkup(React.createElement(Hud));
  assert.match(fullMenuMarkup, /SELECTOR MENU/);
  assert.match(fullMenuMarkup, /selector-context-section-title">Grid</);
  assert.match(fullMenuMarkup, /selector-context-section-title">Shape</);
  assert.match(fullMenuMarkup, /selector-context-section-title">Rotate Selection</);
  assert.match(fullMenuMarkup, /Assemble/);
});

test('PauseScreen hides the green pulsing hero icon on mobile and keeps controls scrollable without pushing Play off-screen', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
    });
  });

  (spaceUiStore as any).patch({ touchMode: true, touchControlsPreference: 'on', hasStarted: false, activeModal: null });
  const mobilePause = renderToStaticMarkup(React.createElement(PauseScreen));
  assert.doesNotMatch(mobilePause, /hero-block-icon/);
  assert.match(mobilePause, /class="controls-guide"[^>]*tabindex="0"/);
  assert.match(mobilePause, /id="start-btn"/);

  (spaceUiStore as any).patch({ touchMode: false, touchControlsPreference: 'off', hasStarted: false, activeModal: null });
  const desktopPause = renderToStaticMarkup(React.createElement(PauseScreen));
  assert.match(desktopPause, /hero-block-icon/);
  assert.match(desktopPause, /class="controls-guide"[^>]*tabindex="0"/);

  const css = readClientStyleCss();
  assert.match(css, /\.hero-box\s*\{[\s\S]*overflow:\s*hidden;/);
  assert.match(css, /\.hero-box\s*>\s*\.controls-guide\s*\{[\s\S]*flex:\s*0 1 auto;[\s\S]*min-height:\s*0;/);
  assert.match(css, /\.controls-guide\s*\{[\s\S]*overflow-y:\s*auto;/);
});

test('Palette and material editor renders as a top-level mobile modal outside tool-subpanel-container and restores touch lock on close', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      paletteEditorOpen: prevSnapshot.paletteEditorOpen,
      mobileToolDrawerOpen: prevSnapshot.mobileToolDrawerOpen,
      selectorContextMenu: prevSnapshot.selectorContextMenu,
    });
  });

  let lockCalls = 0;
  let unlockCalls = 0;
  (spaceUiStore as any).patch({
    controller: {
      setWorldPickingSuspended() {},
      requestLock() { lockCalls++; return Promise.resolve(true); },
      unlock() { unlockCalls++; },
    } as any,
    touchMode: true,
    touchControlsPreference: 'on',
    hasStarted: true,
    mobileToolDrawerOpen: false,
    selectorContextMenu: null,
  });

  spaceUiStore.openColorPicker();
  assert.equal(unlockCalls, 1);
  assert.equal(spaceUiStore.getSnapshot().paletteEditorOpen, true);

  // PaletteEditor mounts in its own top-level overlay layer for only the active slot (no 9-slot grid inside) and a rainbow hue bar, NOT clipped inside .tool-subpanel-container.
  const hudMarkup = renderToStaticMarkup(React.createElement(Hud));
  assert.match(hudMarkup, /id="palette-editor-layer"/);
  assert.match(hudMarkup, /id="palette-editor-dialog"/);
  assert.doesNotMatch(hudMarkup, /class="palette-editor-slots"/);
  assert.match(hudMarkup, /class="hue-spectrum-slider"[^>]*--hue-thumb-color:/);
  assert.match(hudMarkup, /class="material-selector"/);
  assert.doesNotMatch(hudMarkup, /class="tool-subpanel-container"/);

  // TouchControls hides cleanly while the palette/material editor is open.
  assert.equal(renderToStaticMarkup(React.createElement(TouchControls)), '');

  // Closing the palette editor in touch mode restores virtual touch lock.
  spaceUiStore.closeColorPicker(true);
  assert.equal(spaceUiStore.getSnapshot().paletteEditorOpen, false);
  assert.equal(lockCalls, 1);

  // Selector color preview button has explicit dark pixel styling (not browser default button look).
  const css = readClientStyleCss();
  assert.match(css, /\.selector-context-color\s*\{[\s\S]*border:\s*1px solid var\(--border-subtle\)[\s\S]*background:\s*rgba\(255, 255, 255, 0\.06\)/);
  assert.match(css, /\.palette-editor-layer\s*\{[\s\S]*position:\s*fixed;[\s\S]*z-index:\s*2600;/);
  assert.match(css, /\.touch-mode \.palette-editor\s*\{[\s\S]*position:\s*relative;/);
  assert.match(css, /\.hue-spectrum-slider::-webkit-slider-runnable-track\s*\{[\s\S]*background:\s*var\(--hue-gradient\)/);
  assert.match(css, /\.hue-spectrum-slider::-moz-range-track\s*\{[\s\S]*background:\s*var\(--hue-gradient\)/);
});

test('InventoryModal adapts for touch mobile with collapsed market, non-hover card interaction, and responsive backpack CSS', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      activeModal: prevSnapshot.activeModal,
      activeInventoryCategory: prevSnapshot.activeInventoryCategory,
    });
  });

  (spaceUiStore as any).patch({
    touchMode: true,
    touchControlsPreference: 'on',
    activeModal: 'inventory',
    activeInventoryCategory: 'item',
    controller: {
      setWorldPickingSuspended() {},
      activeInventoryCategory: 'item',
      selectedInventoryIndex: 0,
      inventories: {
        item: { items: [{ id: 'it-1', kind: 'blockset', name: 'Bridge', blockCount: 12, blocks: [] }] },
        colorset: { items: [] },
      },
      inventoryItemName: (_cat: string, item: any) => item?.name || 'Item',
    } as any,
  });

  const mobileBackpack = renderToStaticMarkup(React.createElement(InventoryModal));
  assert.match(mobileBackpack, /id="inventory-modal"/);
  assert.match(mobileBackpack, /market-collapsed/);
  assert.match(mobileBackpack, /Tap a slot to equip, swap, or manage/);
  assert.match(mobileBackpack, /Swipe Slots 1–9/);
  assert.doesNotMatch(mobileBackpack, /backpack-slot-edge-actions/);

  const css = readClientStyleCss();
  assert.match(css, /#inventory-modal \.backpack-slots-row\.hotbar-grid\s*\{[\s\S]*overflow-x:\s*auto/);
  assert.match(css, /#inventory-modal \.backpack-tab-panel\.backpack-split-layout\.market-open\s*>\s*\.backpack-main-col\s*\{\s*display:\s*none;/);
  assert.match(css, /#inventory-modal \.colorset-grid\s*\{\s*grid-template-columns:\s*1fr\s*!important;/);
  assert.match(css, /\.touch-mode #inventory-modal \.stl-popover-container\s*\{[\s\S]*position:\s*fixed;/);
});

test('mobile mode enforces landscape orientation via gate, store input lock, orientation API, and manifest', async t => {
  assert.equal(isPortraitViewport(390, 844), true);
  assert.equal(isPortraitViewport(844, 390), false);
  assert.equal(isPortraitViewport(600, 600), false);
  assert.equal(requiresLandscapeOrientation(true, 390, 844), true);
  assert.equal(requiresLandscapeOrientation(true, 844, 390), false);
  assert.equal(requiresLandscapeOrientation(false, 390, 844), false);

  const prevSnapshot = spaceUiStore.getSnapshot();
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  t.after(() => {
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
      landscapeBlocked: prevSnapshot.landscapeBlocked,
    });
    (globalThis as any).window = prevWindow;
    (globalThis as any).document = prevDocument;
  });

  let resetCalls = 0;
  let unlockCalls = 0;
  let lockCalls = 0;
  (spaceUiStore as any).patch({
    touchMode: true,
    touchControlsPreference: 'on',
    hasStarted: true,
    activeModal: null,
    landscapeBlocked: false,
    controller: {
      resetTouchControlState() { resetCalls++; },
      unlock() { unlockCalls++; },
      requestLock() { lockCalls++; },
    } as any,
  });

  // Entering portrait in mobile mode blocks gameplay input and resists Escape.
  spaceUiStore.setLandscapeBlocked(true);
  assert.equal(spaceUiStore.getSnapshot().landscapeBlocked, true);
  assert.equal(spaceUiStore.hasAnyModalOpen(), true);
  assert.equal(spaceUiStore.handleEscape(), false);
  assert.equal(resetCalls, 1);
  assert.equal(unlockCalls, 1);

  // Touch controls hide while landscape gate is shown.
  assert.equal(renderToStaticMarkup(React.createElement(TouchControls)), '');
  const gateNoLock = renderToStaticMarkup(React.createElement(LandscapeOrientationGate));
  assert.match(gateNoLock, /id="landscape-orientation-gate"[^>]*role="dialog"[^>]*aria-modal="true"/);
  assert.match(gateNoLock, /Rotate to Landscape/);
  assert.doesNotMatch(gateNoLock, /id="landscape-lock-btn"/);

  // When Screen Orientation Lock API is available, gate shows Enter Landscape button and lock helper invokes it.
  let fsRequested = false;
  let lockedOrientation = '';
  (globalThis as any).document = {
    fullscreenElement: null,
    documentElement: {
      async requestFullscreen() { fsRequested = true; },
    },
  };
  (globalThis as any).window = {
    innerWidth: 390,
    innerHeight: 844,
    screen: {
      orientation: {
        async lock(orientation: string) { lockedOrientation = orientation; },
      },
    },
  };
  assert.equal(canRequestLandscapeOrientationLock(), true);
  const gateWithLock = renderToStaticMarkup(React.createElement(LandscapeOrientationGate));
  assert.match(gateWithLock, /id="landscape-lock-btn"[^>]*>Enter Landscape</);
  assert.equal(await requestLandscapeOrientationLock(), true);
  assert.equal(fsRequested, true);
  assert.equal(lockedOrientation, 'landscape');

  // Rotating back to landscape clears gate and restores touch virtual lock.
  spaceUiStore.setLandscapeBlocked(false);
  assert.equal(spaceUiStore.getSnapshot().landscapeBlocked, false);
  assert.equal(lockCalls, 1);
  assert.equal(renderToStaticMarkup(React.createElement(LandscapeOrientationGate)), '');

  // Switching out of touch mode clears any active landscape block.
  spaceUiStore.setLandscapeBlocked(true);
  spaceUiStore.setTouchControlsState(false, 'off');
  assert.equal(spaceUiStore.getSnapshot().landscapeBlocked, false);

  // Manifest and HTML declare landscape preference.
  const manifest = JSON.parse(readFileSync(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'));
  assert.equal(manifest.orientation, 'landscape');
  const indexHtml = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(indexHtml, /rel="manifest"[^>]*manifest\.webmanifest/);
});

test('mobile mode disables Code Editor and Tutorial entry with clear PC recommendations', async t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (() => 0) as any;
  t.after(() => {
    globalThis.requestAnimationFrame = prevRaf;
    (spaceUiStore as any).patch({
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
      editingContraption: prevSnapshot.editingContraption,
      entityContextMenu: prevSnapshot.entityContextMenu,
      contraptions: prevSnapshot.contraptions,
      toast: prevSnapshot.toast,
    });
  });

  // 1. Store blocks openCodeEditor and navigateTutorial(true) in touchMode, while allowing navigateTutorial(false).
  const store = new SpaceUiStore();
  const navCalls: boolean[] = [];
  store.setTutorialActions({
    navigate: async enter => { navCalls.push(enter); },
    save: null,
  });
  store.setTouchControlsState(true, 'on');
  const fakeEntity: any = {
    id: 42,
    publicId: 'ent-42',
    rootComponentId: 'root',
    blocks: [],
    entityNodes: new Map(),
    setNodeScriptDraft() {},
  };
  store.openCodeEditor(fakeEntity);
  assert.notEqual(store.getSnapshot().activeModal, 'code');
  assert.equal(store.getSnapshot().editingContraption, null);
  assert.equal(store.getSnapshot().toast?.message, MOBILE_CODE_EDITOR_NOTICE);
  assert.equal(store.getSnapshot().toast?.tone, 'warning');

  await store.navigateTutorial(true);
  assert.deepEqual(navCalls, [], 'mobile mode must not navigate into the PC tutorial');
  assert.equal(store.getSnapshot().toast?.message, MOBILE_TUTORIAL_NOTICE);
  assert.equal(store.getSnapshot().toast?.tone, 'warning');

  await store.navigateTutorial(false);
  assert.deepEqual(navCalls, [false], 'leaving tutorial remains allowed on mobile');

  // Switching into touchMode closes an open desktop Code Editor safely.
  store.setTouchControlsState(false, 'off');
  store.openCodeEditor(fakeEntity);
  assert.equal(store.getSnapshot().activeModal, 'code');
  store.setTouchControlsState(true, 'on');
  assert.equal(store.getSnapshot().activeModal, null);
  assert.equal(store.getSnapshot().toast?.message, MOBILE_CODE_EDITOR_NOTICE);

  // 2. PlayerController.openCodeEditorForTarget also blocks in touchMode.
  const toasts: string[] = [];
  const ctrl: any = Object.create(PlayerController.prototype);
  ctrl.touchMode = true;
  ctrl.hoveredContraption = fakeEntity;
  ctrl.contraptions = { contraptions: [fakeEntity] };
  ctrl.ui = {
    openCodeEditor() { assert.fail('must not open code editor on mobile'); },
    showToast(message: string) { toasts.push(message); },
  };
  assert.equal(ctrl.openCodeEditorForTarget(), false);
  assert.equal(toasts[0], MOBILE_CODE_EDITOR_NOTICE);

  // 3. UI surfaces label Code (PC) and Tutorial (PC) and CodeEditorModal renders PC-only notice defensively.
  (spaceUiStore as any).patch({
    touchMode: true,
    touchControlsPreference: 'on',
    hasStarted: false,
    activeModal: 'code',
    editingContraption: fakeEntity,
    contraptions: { contraptions: [fakeEntity] },
    entityContextMenu: { contraption: fakeEntity, x: 100, y: 100 },
  });

  const codeModal = renderToStaticMarkup(React.createElement(CodeEditorModal));
  assert.match(codeModal, /id="mobile-code-editor-notice"/);
  assert.match(codeModal, /Recommended on PC/);
  assert.doesNotMatch(codeModal, /id="code-input"/);

  const menuMarkup = renderToStaticMarkup(React.createElement(MobileTopRightControls));
  assert.match(menuMarkup, /id="touch-code-btn"[^>]*is-pc-only/);
  assert.match(menuMarkup, />Code \(PC\)</);
  assert.doesNotMatch(menuMarkup, /id="touch-code-btn"[^>]*disabled=/);

  const entityMenu = renderToStaticMarkup(React.createElement(EntityContextMenu));
  assert.match(entityMenu, /aria-label="Open programming interface"[^>]*recommended on PC/i);

  const pauseMarkup = renderToStaticMarkup(React.createElement(PauseScreen));
  assert.match(pauseMarkup, /id="tutorial-btn"[^>]*is-pc-only[^>]*>Tutorial \(PC\)</);
});

test('adaptive left-half joystick anchors at touchstart center, clamps near viewport edges, and yields to left-half 3D gizmos', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  t.after(() => {
    (spaceUiStore as any).patch({
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
      mobileMenuOpen: prevSnapshot.mobileMenuOpen,
      mobileToolDrawerOpen: prevSnapshot.mobileToolDrawerOpen,
    });
  });

  // 1. Interior touches (including near the 50% midline) keep exact touchstart coordinates as joystick center.
  const bounds = { viewportWidth: 844, viewportHeight: 390, joystickSize: 94, edgePadding: 8 };
  assert.deepEqual(clampAdaptiveJoystickCenter(180, 210, bounds), { x: 180, y: 210 });
  assert.deepEqual(clampAdaptiveJoystickCenter(410, 195, bounds), { x: 410, y: 195 });

  // Outer-bezel touches clamp so the full ring stays visible inside the viewport.
  assert.deepEqual(clampAdaptiveJoystickCenter(12, 10, bounds), { x: 55, y: 55 });
  assert.deepEqual(clampAdaptiveJoystickCenter(200, 385, bounds), { x: 200, y: 335 });

  // 2. TouchControls renders the adaptive left-half capture zone and disables it while menu/drawer overlays are open.
  spaceUiStore.setTouchControlsState(true, 'on');
  spaceUiStore.startGame(false);
  (spaceUiStore as any).patch({ mobileMenuOpen: false, mobileToolDrawerOpen: false });
  const activeMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(activeMarkup, /id="touch-joystick-zone"[^>]*class="touch-joystick-zone"[^>]*role="application"/);
  assert.match(activeMarkup, /id="touch-joystick"[^>]*aria-hidden="true"/);

  (spaceUiStore as any).patch({ mobileMenuOpen: true });
  const menuOpenMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(menuOpenMarkup, /id="touch-joystick-zone"[^>]*is-disabled/);

  (spaceUiStore as any).patch({ mobileMenuOpen: false, mobileToolDrawerOpen: true });
  const drawerOpenMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(drawerOpenMarkup, /id="touch-joystick-zone"[^>]*is-disabled/);

  // 3. CSS covers the left half at z-index 5 (above canvas 1, below nameplates 10 / HUD 46+) and floats the active joystick at touch coordinates.
  const css = readClientStyleCss();
  const layerMatch = css.match(/\.touch-controls-layer\s*\{([^}]*)\}/);
  assert.ok(layerMatch, 'expected .touch-controls-layer rule');
  assert.doesNotMatch(layerMatch[1], /z-index:/, 'touch-controls-layer must not create a stacking context trapping touch-joystick-zone above nameplates');
  assert.doesNotMatch(layerMatch[1], /position:\s*fixed/, 'position: fixed without z-index creates a stacking context at level 0 behind #canvas-container (z-index: 1)');

  const zoneMatch = css.match(/\.touch-joystick-zone\s*\{([^}]*)\}/);
  assert.ok(zoneMatch, 'expected .touch-joystick-zone rule');
  assert.match(zoneMatch[1], /position:\s*fixed/);
  assert.match(zoneMatch[1], /left:\s*0/);
  assert.match(zoneMatch[1], /width:\s*50%/);
  assert.match(zoneMatch[1], /z-index:\s*5/);
  assert.match(zoneMatch[1], /touch-action:\s*none/);
  assert.match(zoneMatch[1], /-webkit-user-select:\s*none/);

  const floatingMatch = css.match(/\.touch-joystick\.is-floating\s*\{([^}]*)\}/);
  assert.ok(floatingMatch, 'expected .touch-joystick.is-floating rule');
  assert.match(floatingMatch[1], /position:\s*fixed/);
  assert.match(floatingMatch[1], /transform:\s*translate\(-50%,\s*-50%\)/);

  // 4. Left-half touches yield to 3D gizmos via tryBeginTouchGizmoDrag and do not trigger right-half look tracking.
  const ctrl: any = Object.create(PlayerController.prototype);
  ctrl.lastTouchEventAt = 0;
  ctrl.observedTouchPointer = true;
  ctrl.touchGizmoPointerId = null;
  ctrl.touchGizmoKind = null;
  ctrl.worldPickingSuspended = false;
  ctrl.activeTool = SpecialTool.MODELING;
  ctrl.isLocked = true;
  ctrl.sceneTouchPointers = new Map();
  ctrl.sound = { init() {} };
  ctrl.ui = {
    hasAnyModalOpen: () => false,
    isEntityContextMenuOpen: () => false,
    getSnapshot: () => ({ selectorContextMenu: null }),
  };

  const joystickZoneTarget = {
    id: 'touch-joystick-zone',
    closest: (selector: string) => (selector.includes('#touch-joystick-zone') ? { id: 'touch-joystick-zone' } : null),
  };

  let prevented = false;
  ctrl.modeling = { beginTouchGizmoDrag: () => true };
  const gizmoEvent = {
    pointerType: 'touch',
    pointerId: 11,
    clientX: 160,
    clientY: 200,
    target: joystickZoneTarget,
    preventDefault() { prevented = true; },
  } as any;
  assert.equal(ctrl.tryBeginTouchGizmoDrag(gizmoEvent), true);
  assert.equal(ctrl.touchGizmoPointerId, 11);
  assert.equal(ctrl.touchGizmoKind, 'modeling');
  assert.equal(prevented, true);

  // When no gizmo handle is hit, tryBeginTouchGizmoDrag returns false so the adaptive joystick takes ownership,
  // and handleSceneTouchPointerDown ignores #touch-joystick-zone so camera look stays on the right half.
  ctrl.touchGizmoPointerId = null;
  ctrl.touchGizmoKind = null;
  ctrl.modeling = { beginTouchGizmoDrag: () => false };
  const emptyLeftEvent = {
    pointerType: 'touch',
    pointerId: 12,
    clientX: 160,
    clientY: 200,
    target: joystickZoneTarget,
    preventDefault() {},
  } as any;
  assert.equal(ctrl.tryBeginTouchGizmoDrag(emptyLeftEvent), false);
  ctrl.handleSceneTouchPointerDown(emptyLeftEvent);
  assert.equal(ctrl.sceneTouchPointers.size, 0);
});

test('joystick remembers last position across sessions, fly mode adds descend next to SPACE, and top-left logo links home', t => {
  const prevSnapshot = spaceUiStore.getSnapshot();
  const prevLocalStorage = globalThis.localStorage;
  const storeMap = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storeMap.get(key) ?? null,
      setItem: (key: string, value: string) => { storeMap.set(key, String(value)); },
      removeItem: (key: string) => { storeMap.delete(key); },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: prevLocalStorage,
    });
    (spaceUiStore as any).patch({
      controller: prevSnapshot.controller,
      touchMode: prevSnapshot.touchMode,
      touchControlsPreference: prevSnapshot.touchControlsPreference,
      hasStarted: prevSnapshot.hasStarted,
      activeModal: prevSnapshot.activeModal,
      mobileMenuOpen: prevSnapshot.mobileMenuOpen,
    });
  });

  // 1. Saved joystick position clamps to the left half [0, 0.5] and persists/restores cleanly.
  assert.equal(normalizeSavedJoystickPosition(null), null);
  assert.deepEqual(normalizeSavedJoystickPosition({ rx: 0.9, ry: -0.2 }), { rx: 0.5, ry: 0 });
  const saved = saveJoystickPosition({ rx: 0.25, ry: 0.6 });
  assert.deepEqual(saved, { rx: 0.25, ry: 0.6 });
  assert.deepEqual(readStoredJoystickPosition(), { rx: 0.25, ry: 0.6 });
  const resolved = resolveSavedJoystickCenter(readStoredJoystickPosition(), {
    viewportWidth: 844,
    viewportHeight: 390,
    joystickSize: 94,
    edgePadding: 8,
  });
  assert.deepEqual(resolved, { x: 211, y: 234 });

  // Clamping protects outer bezels on restore as well.
  assert.deepEqual(
    resolveSavedJoystickCenter({ rx: 0.01, ry: 0.99 }, {
      viewportWidth: 844,
      viewportHeight: 390,
      joystickSize: 94,
      edgePadding: 8,
    }),
    { x: 55, y: 335 },
  );

  // 2. Fly mode shows Descend button right beside SPACE in .touch-primary-pad.is-flying, hidden otherwise.
  spaceUiStore.setTouchControlsState(true, 'on');
  spaceUiStore.startGame(false);
  (spaceUiStore as any).patch({
    controller: { setWorldPickingSuspended() {}, physics: { isFlying: false }, isDriving: false } as any,
    mobileMenuOpen: false,
  });
  const walkingMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.doesNotMatch(walkingMarkup, /id="touch-fly-descend-btn"/);
  assert.doesNotMatch(walkingMarkup, /touch-primary-pad is-flying/);

  (spaceUiStore as any).patch({
    controller: { setWorldPickingSuspended() {}, physics: { isFlying: true }, isDriving: false } as any,
  });
  const flyingMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.match(flyingMarkup, /class="touch-primary-pad is-flying"/);
  assert.match(flyingMarkup, /id="touch-fly-descend-btn"[^>]*aria-label="DOWN: Descend"/);
  assert.match(flyingMarkup, /id="touch-jump-btn"[^>]*aria-label="SPACE: Up"/);

  (spaceUiStore as any).patch({
    controller: { setWorldPickingSuspended() {}, physics: { isFlying: true }, isDriving: true } as any,
  });
  const drivingMarkup = renderToStaticMarkup(React.createElement(TouchControls));
  assert.doesNotMatch(drivingMarkup, /id="touch-fly-descend-btn"/);

  // CSS defines uniform side-by-side descend & space grid areas and translucent remembered floating rest state.
  const css = readClientStyleCss();
  assert.match(css, /\.touch-primary-pad\.is-flying\s*\{[^}]*grid-template-areas:\s*"lmb rmb"\s*"descend space"/);
  assert.match(css, /\.touch-action-descend\s*\{[^}]*grid-area:\s*descend/);
  const floatingRule = css.match(/\.touch-joystick\.is-floating\s*\{([^}]*)\}/);
  assert.ok(floatingRule, 'expected .touch-joystick.is-floating rule');
  assert.doesNotMatch(floatingRule[1], /opacity:\s*1/, 'remembered resting joystick keeps calm resting opacity until .is-active');

  // 3. Top-left logo links back to the homepage in both mobile and desktop HUD with a single unique ID and pulsing dot indicator.
  assert.equal(homePageUrl(), '/');
  (spaceUiStore as any).patch({ touchMode: true, mobileMenuOpen: true });
  const mobileHud = renderToStaticMarkup(React.createElement(Hud));
  assert.match(mobileHud, /<a[^>]*id="hud-home-logo"[^>]*href="\/"[^>]*aria-label="EntropyDrop — Back to Homepage"/);
  assert.equal((mobileHud.match(/id="hud-home-logo"/g) || []).length, 1);
  assert.match(mobileHud, /class="hud-badge-dot"/);
  assert.doesNotMatch(mobileHud, /hud-home-logo-mark/);

  (spaceUiStore as any).patch({ touchMode: false, mobileMenuOpen: false });
  const desktopHud = renderToStaticMarkup(React.createElement(Hud));
  assert.match(desktopHud, /<a[^>]*id="hud-home-logo"[^>]*href="\/"[^>]*aria-label="EntropyDrop · Space — Back to Homepage"/);
  assert.equal((desktopHud.match(/id="hud-home-logo"/g) || []).length, 1);
  assert.match(desktopHud, /class="hud-badge-dot"/);
  assert.doesNotMatch(desktopHud, /hud-home-logo-mark/);
});
