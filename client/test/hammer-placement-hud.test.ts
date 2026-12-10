import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readClientStyleCss } from './style-css.ts';
import { registerHooks } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as THREE from 'three';
import { ContraptionManager } from '@entropydrop/space-engine/contraption/ContraptionManager.ts';
import { BlockTypes } from '@entropydrop/space-engine/voxel/BlockTypes.ts';
import { applyCameraBend, bendPoint, getWorldProjection, setWorldProjection } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { PlayerController, SpecialTool } from '../src/engine/controls/PlayerController.ts';
import { spaceUiStore, SpaceUiStore } from '../src/ui/react/store/SpaceUiStore.ts';
import { HammerPlacementHudProjector } from '../src/ui/react/utils/hammerPlacementHud.ts';

const componentUrl = new URL('../src/ui/react/components/EntityMenus.tsx', import.meta.url).href;
const componentsUrl = new URL('../src/ui/react/components/', import.meta.url).href;
const hook = registerHooks({
  load(url, context, nextLoad) {
    if (!url.startsWith(componentsUrl) || !url.endsWith('.tsx')) return nextLoad(url, context);
    return {
      format: 'module',
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
        compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
      }).outputText
    };
  }
});
const { EntityNameplates } = await import(componentUrl);
hook.deregister();

const blockSet = (name = 'Cube', blocks = [{ dx: 0, dy: 0, dz: 0, size: 1, color: 0x48dbfb, materialId: 1 }]) => ({
  kind: 'blockset',
  name,
  blockCount: blocks.length,
  blocks
});

const entitySlot = (name = 'Wheel') => ({
  kind: 'entity',
  name,
  rootComponentId: 'root',
  blockCount: 1,
  blocks: [{ localX: 0, localY: 0, localZ: 0, size: 1, color: 0x48dbfb, block: BlockTypes.COLOR_BLOCK, entityId: 'root' }],
  scripts: [],
  enabled: [],
  childEntities: [],
  constraints: []
});

function createHarness(slot: any = blockSet(), micro = false, store: SpaceUiStore = new SpaceUiStore()) {
  const c: any = Object.create(PlayerController.prototype);
  c.activeTool = SpecialTool.HAMMER;
  c.hammerMicroMode = micro;
  c.inventorySlots = [slot];
  c.selectedInventoryIndex = 0;
  c.isLocked = true;
  c.pointerLockDesired = true;
  c.keys = {};
  c.world = {};
  c.contraptions = { contraptions: [] };
  c.currentRaycast = {
    hit: true,
    hitPos: { x: 4, y: 19, z: 6 },
    entry: { x: 4.5, y: 20, z: 6.5 },
    normal: { x: 0, y: 1, z: 0 }
  };
  c.tryClickRunningEntity = () => false;
  c.ui = store;
  c.requestLock = () => { c.isLocked = true; store.setPointerLocked(true); };
  c.unlock = () => { c.isLocked = false; store.setPointerLocked(false); };
  c.activateTool = (tool: string) => { c.activeTool = tool; };
  (store as any).patch({ controller: c, hasStarted: true, pointerLocked: true, activeModal: null, apiDocsOpen: false });
  const commands: any[] = [];
  c.performBasicAction = (command: any) => { commands.push(command); return { placed: 1 }; };
  return { c, store, commands };
}

function renderWithController(controller: any) {
  const original = spaceUiStore.getSnapshot();
  try {
    (spaceUiStore as any).patch({
      controller,
      contraptions: controller?.contraptions ?? { contraptions: [] },
      hasStarted: true,
      activeModal: null,
      apiDocsOpen: false
    });
    return renderToStaticMarkup(React.createElement(EntityNameplates));
  } finally {
    (spaceUiStore as any).patch(original);
  }
}

test('EntityNameplates renders the floating Hammer placement HUD only during pre-placement with clear Enter/XYZ/RMB guidance', () => {
  const { c } = createHarness(blockSet('Bridge Block'), false, spaceUiStore);
  const before = renderWithController(c);
  assert.doesNotMatch(before, /id="hammer-placement-hud"/, 'no placement HUD while merely hovering');

  assert.equal(c.handleLeftClick(), true);
  const during = renderWithController(c);
  assert.match(during, /id="hammer-placement-hud"/);
  assert.match(during, /role="group" aria-label="Hammer placement controls"/);
  assert.match(during, /class="entity-nameplate-name" title="Bridge Block">Bridge Block<\/span>/);
  assert.match(during, /Pre-placement · STD \(1 m\)/);
  assert.match(during, /data-hammer-placement-action="confirm"[^>]*data-entity-nameplate-control="hammer-confirm"/);
  assert.match(during, /<span>Place<\/span><kbd>Enter<\/kbd>/);
  assert.match(during, /data-hammer-placement-action="cancel"[^>]*data-entity-nameplate-control="hammer-cancel"/);
  assert.match(during, /<span>Cancel<\/span><kbd>RMB<\/kbd>/);
  assert.match(during, /Drag <b class="axis-x">X<\/b> <b class="axis-y">Y<\/b> <b class="axis-z">Z<\/b> \(LMB\)/);
  assert.match(during, /<kbd>Enter<\/kbd> place/);
  assert.match(during, /<kbd>RMB<\/kbd> \/ <kbd>Esc<\/kbd> cancel/);

  c.cancelHammerPlacement(false);
  const after = renderWithController(c);
  assert.doesNotMatch(after, /id="hammer-placement-hud"/, 'HUD clears when pre-placement ends');
});

test('installation pre-placement HUD names the parent target, switches confirm to Attach, and warns if the target becomes unavailable', () => {
  const { c } = createHarness(entitySlot('Front Wheel'), true, spaceUiStore);
  const manager: any = new ContraptionManager(new THREE.Scene(), null, null, null);
  const target = manager.buildFromSlot(entitySlot('Chassis'), new THREE.Vector3(4, 19, 6), null, false)!;
  target.rootComponentName = 'Chassis';
  target.stopAllNodeScripts();
  c.contraptions = manager;
  c.hoveredContraptionHit = {
    contraption: target,
    entityId: 'root',
    point: target.entityLocalToWorld('root', new THREE.Vector3(0.5, 0.5, 1)),
    normal: new THREE.Vector3(0, 0, 1),
    worldNormal: new THREE.Vector3(0, 0, 1)
  };
  assert.equal(c.handleLeftClick(), true);

  const attachMarkup = renderWithController(c);
  assert.match(attachMarkup, /Attach to Chassis · MICRO/);
  assert.match(attachMarkup, /<span>Attach<\/span><kbd>Enter<\/kbd>/);
  assert.doesNotMatch(attachMarkup, /data-hammer-placement-action="confirm"[^>]*disabled=/);

  target.scriptStatus = 'running';
  const warningMarkup = renderWithController(c);
  assert.match(warningMarkup, /hammer-placement-hud is-warning/);
  assert.match(warningMarkup, /Target unavailable/);
  assert.match(warningMarkup, /data-hammer-placement-action="confirm"[^>]*disabled=/);
  assert.doesNotMatch(warningMarkup, /data-hammer-placement-action="cancel"[^>]*disabled=/);

  c.cancelHammerPlacement(false);
  target.dispose();
});

test('HammerPlacementSession.getHudAnchor tracks rotated bounds, axis drags, and lifts clear of XYZ gizmo arrows', t => {
  const tallSlot = blockSet('Tower', [0, 1, 2, 3].map(dy => ({ dx: 0, dy, dz: 0, size: 1, color: 0x48dbfb, materialId: 1 })));
  const { c } = createHarness(tallSlot);
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 800 / 600, 0.1, 1000);
  camera.position.set(4.5, 22, 16);
  camera.lookAt(4.5, 22, 6.5);
  c.camera = camera;
  c.sceneRenderer = { scene };
  t.after(() => c.cancelHammerPlacement(false));

  assert.equal(c.handleLeftClick(), true);
  const initial = c.hammerPlacement.getHudAnchor()!;
  assert.ok(initial);
  assert.ok(initial.anchor.distanceTo(new THREE.Vector3(4.5, 24, 6.5)) < 1e-6);
  assert.ok(initial.center.distanceTo(new THREE.Vector3(4.5, 22, 6.5)) < 1e-6);

  c.hammerPlacement.moveAlongAxis('x', 2);
  c.hammerPlacement.moveAlongAxis('y', 1);
  const moved = c.hammerPlacement.getHudAnchor()!;
  assert.ok(moved.anchor.distanceTo(new THREE.Vector3(6.5, 25, 6.5)) < 1e-6);

  // Small 1x1x1 preview viewed from a distance has a gizmo extending above bounds.maxY.
  c.cancelHammerPlacement(false);
  c.inventorySlots = [blockSet('Tiny')];
  camera.position.set(4.5, 21, 24);
  assert.equal(c.handleLeftClick(), true);
  c.hammerPlacement.update();
  const smallAnchor = c.hammerPlacement.getHudAnchor()!;
  assert.ok(smallAnchor.anchor.y > c.inventoryPlacementPreview.position.y + 1,
    'HUD anchor lifts above the +Y gizmo arrow on small previews');
});

test('HammerPlacementHudProjector follows bent torus/flat cameras and docks cleanly when tall or off-screen', t => {
  const originalProjection = getWorldProjection();
  t.after(() => setWorldProjection(originalProjection));
  const projector = new HammerPlacementHudProjector();
  const viewport = { width: 1000, height: 700 };

  for (const projection of ['flat', 'torus'] as const) {
    setWorldProjection(projection);
    const camera = new THREE.PerspectiveCamera(75, viewport.width / viewport.height, 0.1, 10000);
    camera.position.set(10.5, 17.5, 18);
    camera.lookAt(10.5, 17.5, 10.5);
    applyCameraBend(camera);
    camera.updateMatrixWorld(true);
    const cameraMatrix = camera.matrixWorld.clone();

    const anchor = new THREE.Vector3(10.5, 18.5, 10.5);
    const center = new THREE.Vector3(10.5, 17.5, 10.5);
    const projected = projector.project(anchor, center, camera, viewport)!;
    const expected = bendPoint(anchor.x, anchor.y, anchor.z, new THREE.Vector3()).project(camera);
    assert.equal(projected.docked, false, `${projection}: visible anchor floats above the ghost`);
    assert.ok(Math.abs(projected.x - (expected.x + 1) * viewport.width / 2) < 1e-6);
    assert.ok(Math.abs(projected.y - (1 - expected.y) * viewport.height / 2) < 1e-6);
    assert.deepEqual(camera.matrixWorld, cameraMatrix, 'projector must not mutate camera');

    // Tall structure whose top extends above the viewport while center remains visible.
    const tallAnchor = new THREE.Vector3(10.5, 45, 10.5);
    const tallCenter = new THREE.Vector3(12, 17.5, 10.5);
    const tallProjected = projector.project(tallAnchor, tallCenter, camera, viewport, { width: 280, height: 52 })!;
    const expectedCenter = bendPoint(tallCenter.x, tallCenter.y, tallCenter.z, new THREE.Vector3()).project(camera);
    assert.equal(tallProjected.docked, true);
    assert.ok(Math.abs(tallProjected.x - (expectedCenter.x + 1) * viewport.width / 2) < 1e-6,
      `${projection}: tall preview pins horizontally above its visible center`);
    assert.equal(tallProjected.y, 16 + 52);

    // Behind the camera: docks cleanly at top-center.
    const behindAnchor = new THREE.Vector3(10.5, 18.5, 40);
    const behindCenter = new THREE.Vector3(10.5, 17.5, 40);
    const behindProjected = projector.project(behindAnchor, behindCenter, camera, viewport, { width: 280, height: 52 })!;
    assert.equal(behindProjected.docked, true);
    assert.equal(behindProjected.x, viewport.width / 2);
    assert.equal(behindProjected.y, 16 + 52);

    // Narrow viewport lowers docked position clear of the top bar.
    const narrowProjected = projector.project(behindAnchor, behindCenter, camera, { width: 640, height: 700 }, { width: 280, height: 52 })!;
    assert.equal(narrowProjected.y, 68 + 52);
  }
});

test('pointer-locked crosshair LMB clicks on Hammer placement HUD buttons confirm or cancel without dragging axes', t => {
  const previousDocument = globalThis.document;
  const previousWindow = globalThis.window;
  t.after(() => {
    globalThis.document = previousDocument;
    globalThis.window = previousWindow;
  });

  let hitButton: any = null;
  const body = {};
  globalThis.window = { innerWidth: 800, innerHeight: 600 } as any;
  globalThis.document = {
    body,
    pointerLockElement: body,
    elementFromPoint(x: number, y: number) {
      assert.equal(x, 400);
      assert.equal(y, 300);
      return hitButton ? { closest: (selector: string) => selector === '[data-hammer-placement-action]' ? hitButton : null } : null;
    }
  } as any;

  // Confirm via pointer-locked click on Place button.
  const confirmHarness = createHarness(blockSet());
  assert.equal(confirmHarness.c.handleLeftClick(), true);
  hitButton = { dataset: { hammerPlacementAction: 'confirm' }, disabled: false };
  let prevented = false;
  let stopped = false;
  assert.equal(confirmHarness.c.hammerPlacement.pointerDown({
    button: 0,
    target: body,
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; }
  } as any), true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(confirmHarness.commands.length, 1);
  assert.equal(confirmHarness.c.hammerPlacementActive, false);
  assert.equal(confirmHarness.store.getSnapshot().hammerPlacement.active, false);

  // Disabled confirm button must not trigger.
  const disabledHarness = createHarness(blockSet());
  assert.equal(disabledHarness.c.handleLeftClick(), true);
  hitButton = { dataset: { hammerPlacementAction: 'confirm' }, disabled: true };
  assert.equal(disabledHarness.store.tryTriggerHammerPlacementControlAtPointer({ button: 0, target: body }), false);
  assert.equal(disabledHarness.commands.length, 0);
  assert.equal(disabledHarness.c.hammerPlacementActive, true);

  // Cancel via pointer-locked click on Cancel button.
  hitButton = { dataset: { hammerPlacementAction: 'cancel' }, disabled: false };
  assert.equal(disabledHarness.c.hammerPlacement.pointerDown({
    button: 0,
    target: body,
    preventDefault() {},
    stopPropagation() {}
  } as any), true);
  assert.equal(disabledHarness.commands.length, 0);
  assert.equal(disabledHarness.c.hammerPlacementActive, false);
  assert.equal(disabledHarness.store.getSnapshot().hammerPlacement.active, false);
});

test('Hammer placement HUD CSS preserves entity nameplate rules, 24px targets, focus-visible, and aimed states', () => {
  const css = readClientStyleCss();
  assert.ok(css.includes('.entity-nameplate.hammer-placement-hud {'));
  const btnRule = css.match(/\.hammer-placement-btn \{([^}]+)\}/)![1];
  assert.match(btnRule, /min-block-size:\s*24px;/);
  assert.match(btnRule, /min-inline-size:\s*24px;/);
  assert.ok(css.includes('.hammer-placement-btn:focus-visible {'));
  assert.ok(css.includes('.entity-nameplates .hammer-placement-btn.confirm.is-aimed {'));
  assert.ok(css.includes('.entity-nameplates .hammer-placement-btn.cancel.is-aimed {'));
  assert.ok(css.includes('@media (prefers-reduced-motion: no-preference)'));
  assert.ok(css.includes('@media (pointer: coarse)'));
});
