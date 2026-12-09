import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Contraption } from '@entropydrop/space-engine/contraption/Contraption.ts';
import { applyCameraBend, bendPoint, getWorldProjection, setWorldProjection, TORUS_SIZE_X } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { entityDisplayName, entityRunStatus, EntityNameplateProjector, EntityNameplateAimHighlighter } from '../src/ui/react/utils/entityNameplate.ts';

function aimFixture() {
  const classList = () => {
    const values = new Set<string>();
    return { add: (name: string) => { values.add(name); }, remove: (name: string) => { values.delete(name); },
      contains: (name: string) => values.has(name), toggle: (name: string, enabled: boolean) => { enabled ? values.add(name) : values.delete(name); } };
  };
  const playback = { classList: classList(), disabled: false };
  const menu = { classList: classList(), disabled: false };
  const outside = { classList: classList() };
  let hit: any = null;
  const queries: number[][] = [];
  const root: any = { classList: classList(), contains: (node: any) => node === playback || node === menu,
    ownerDocument: { elementFromPoint(x: number, y: number) { queries.push([x, y]); return hit; } } };
  return { root, playback, menu, outside, queries,
    aim(control: any) { hit = { closest(selector: string) {
      assert.equal(selector, '[data-entity-nameplate-control]'); return control;
    } }; }, miss() { hit = null; } };
}

test('locked nameplates hit-test only the screen center and move highlight from playback to menu', () => {
  const fixture = aimFixture(), highlighter = new EntityNameplateAimHighlighter();
  fixture.aim(fixture.playback); // Hit an inner SVG, closest() returns its marked control.
  highlighter.update(fixture.root, true, { width: 800, height: 600 });
  assert.deepEqual(fixture.queries, [[400, 300]]);
  assert.ok(fixture.root.classList.contains('is-pointer-locked'));
  assert.ok(fixture.playback.classList.contains('is-aimed'));
  highlighter.update(fixture.root, true, { width: 800, height: 600 });
  assert.ok(fixture.playback.classList.contains('is-aimed'), 'same target keeps its highlight');
  fixture.aim(fixture.menu);
  highlighter.update(fixture.root, true, { width: 800, height: 600 });
  assert.equal(fixture.playback.classList.contains('is-aimed'), false);
  assert.ok(fixture.menu.classList.contains('is-aimed'));
  highlighter.clear(fixture.root);
  assert.equal(fixture.menu.classList.contains('is-aimed'), false);
  assert.equal(fixture.root.classList.contains('is-pointer-locked'), false);
});

test('unlock, menus, lost aim, invalid viewport, disabled or occluded controls clear crosshair highlights', () => {
  for (const reason of ['unlock', 'blocked', 'miss', 'invalid viewport', 'disabled', 'outside', 'no control'] as const) {
    const fixture = aimFixture(), highlighter = new EntityNameplateAimHighlighter();
    fixture.aim(fixture.menu);
    highlighter.update(fixture.root, true, { width: 800, height: 600 });
    if (reason === 'miss') fixture.miss();
    if (reason === 'disabled') fixture.menu.disabled = true;
    if (reason === 'outside') fixture.aim(fixture.outside);
    if (reason === 'no control') fixture.aim(null);
    highlighter.update(fixture.root, reason !== 'unlock', { width: reason === 'invalid viewport' ? 0 : 800, height: 600 }, reason === 'blocked');
    assert.equal(fixture.menu.classList.contains('is-aimed'), false, reason);
    assert.equal(fixture.outside.classList.contains('is-aimed'), false, 'other overlays must not be highlighted');
    if (['unlock', 'blocked', 'invalid viewport'].includes(reason)) assert.equal(fixture.queries.length, 1, 'do not hit-test inactive aim');
    assert.equal(fixture.root.classList.contains('is-pointer-locked'), reason !== 'unlock');
  }
});

test('labels show names and local/remote executor names without confusing frozen playback with Stop', () => {
  const local: any = { id: 'one', rootComponentName: 'Walker', scriptStatus: 'running' };
  assert.equal(entityDisplayName(local), 'Walker');
  assert.equal(entityRunStatus(local, 'Alice').text, 'Running · Alice');
  assert.equal(entityRunStatus({ ...local, scriptStatus: 'stopped' }, 'Alice').text, 'Stopped');
  assert.equal(entityRunStatus({ ...local, isWrenchGrabbed: true }).running, false);
  assert.equal(entityRunStatus({ scriptStatus: 'stopped', isPhysicsSimulationEnabled: () => true }, 'Alice').text,
    'Stopped', 'decoupled physics stays active while script status is Stopped');
  const remotePhysics = { ...local, scriptStatus: 'stopped', serverManaged: true, serverExecutesLocally: false,
    serverDesiredRunState: 'stopped', serverExecutionLeaseKind: 'physics', serverExecutorName: 'Alice',
    serverExecutionLeaseExpiresAt: new Date(20_000).toISOString() };
  assert.equal(entityRunStatus(remotePhysics, 'Bob', 10_000).text, 'Stopped');
  assert.equal(entityRunStatus({ ...remotePhysics, serverDesiredRunState: 'running' }, 'Bob', 10_000).text,
    'Starting · waiting for an execution endpoint');
  const remote = { ...local, scriptStatus: 'stopped', serverManaged: true, serverExecutesLocally: false,
    serverDesiredRunState: 'running', serverOwnerName: 'Alice', serverExecutorName: 'Alice',
    serverExecutionLeaseExpiresAt: new Date(20_000).toISOString() };
  assert.deepEqual(entityRunStatus(remote, 'Bob', 10_000), {
    running: true, tone: 'running', icon: 'play', caption: 'Alice', text: 'Running · Alice'
  });
  assert.equal(entityRunStatus(remote, 'Bob', 20_001).text, 'Starting · waiting for an execution endpoint');
  assert.equal(entityRunStatus({ ...remote, serverDesiredRunState: 'stopped' }, 'Bob', 10_000).text, 'Stopped');
});

test('server hosting is explicitly distinguished even though browser simulation is stopped', () => {
  const hosted = { serverManaged: true, serverExecutionMode: 'hosted', serverHostingEnabled: true,
    serverDesiredRunState: 'running', scriptStatus: 'stopped', serverExecutorName: 'wrong browser' };
  assert.deepEqual(entityRunStatus(hosted), {
    running: true, tone: 'hosted', icon: 'play', caption: 'Server hosting', text: 'Server hosting · running'
  });
  assert.equal(entityRunStatus({ ...hosted, serverHostingEnabled: false }).text, 'Server hosting · paused');
  assert.equal(entityRunStatus({ ...hosted, serverDesiredRunState: 'stopped' }).text, 'Server hosting · stopped');
});

test('icon status keeps executor/hosting captions and full tooltip descriptions', () => {
  assert.deepEqual(entityRunStatus({ scriptStatus: 'stopped' }, 'Alice'), {
    running: false, tone: 'stopped', icon: 'stop', caption: '', text: 'Stopped'
  });
  const running = entityRunStatus({ scriptStatus: 'running' }, 'Running · Alice');
  assert.equal(running.icon, 'play');
  assert.equal(running.caption, 'Running · Alice', 'executor names are not parsed out of formatted status text');
  const waiting = entityRunStatus({ serverManaged: true, serverDesiredRunState: 'running', serverOwnerName: 'Alice' });
  assert.equal(waiting.icon, 'waiting');
  assert.equal(waiting.caption, 'Waiting for executor');
  assert.equal(waiting.text, 'Starting · waiting for an execution endpoint');
  const paused = entityRunStatus({ serverManaged: true, serverExecutionMode: 'hosted', serverDesiredRunState: 'running' });
  assert.equal(paused.icon, 'pause');
  assert.equal(paused.caption, 'Server hosting');
  assert.equal(paused.text, 'Server hosting · paused');
  assert.equal(entityRunStatus({ serverManaged: true, serverExecutionMode: 'hosted', serverHostingEnabled: true,
    serverDesiredRunState: 'stopped' }).icon, 'stop');
});

function entityAndCamera() {
  const entity = new Contraption('plate', [{ localX: 0, localY: 0, localZ: 0, color: 0xff9900, size: 1, entityId: 'root' }],
    new THREE.Vector3(10, 16, 10), new THREE.Scene(), { rootComponentName: 'Plate' });
  const camera = new THREE.PerspectiveCamera(75, 800 / 600, 0.1, 10000);
  camera.position.set(10.5, 17.3, 17);
  camera.lookAt(10.5, 17.3, 10.5);
  applyCameraBend(camera);
  camera.updateMatrixWorld(true);
  return { entity, camera };
}

test('nameplates follow the bent torus camera and presentation transforms, not camera/geometry helpers', () => {
    const { entity, camera } = entityAndCamera();
    const projector = new EntityNameplateProjector();
    const viewport = { width: 800, height: 600 };
    const before = projector.project(entity, camera, viewport)!;
    const expected = bendPoint(10.5, 17, 10.5, new THREE.Vector3()).project(camera);
    assert.ok(before && Math.abs(before.x - (expected.x + 1) * 400) < 1e-7
      && Math.abs(before.y - (1 - expected.y) * 300) < 1e-7);
    const originalPosition = camera.position.clone();
    entity.rootGroup.position.x += 0.8; // presentation-only movement
    const after = projector.project(entity, camera, viewport)!;
    assert.ok(after.x > before.x + 20);
    assert.ok(camera.position.equals(originalPosition), 'overlay must not bend the camera twice');
    entity.setCollisionSimulationEnabled(false);
    assert.ok(projector.project(entity, camera, viewport), 'collision-disabled visible entities keep their labels');
    entity.dispose();
});

test('projector hides behind-camera/offscreen/empty entities and uses updated authored height after edits', () => {
  const { entity, camera } = entityAndCamera();
  const projector = new EntityNameplateProjector();
  const viewport = { width: 800, height: 600 };
  const before = projector.project(entity, camera, viewport)!;
  entity.blocks.push({ localX: 0, localY: 1, localZ: 0, size: 1, color: 0xff9900, entityId: 'root' });
  entity.rebuildAfterBlockChange();
  const after = projector.project(entity, camera, viewport)!;
  assert.ok(after.y < before.y - 20, 'new geometry raises the overhead anchor');
  const expected = bendPoint(10.5, 17.5, 10.5, new THREE.Vector3()).project(camera);
  assert.ok(Math.abs(after.x - (expected.x + 1) * 400) < 1e-7
    && Math.abs(after.y - (1 - expected.y) * 300) < 1e-7, 'height changes keep the original pivot anchor');
  assert.equal(projector.project(entity, camera, { width: 0, height: 600 }), null);
  entity.rootGroup.position.z += 20;
  assert.equal(projector.project(entity, camera, viewport), null);
  entity.rootGroup.position.z -= 20;
  entity.rootGroup.position.x += 100;
  assert.equal(projector.project(entity, camera, viewport), null);
  entity.dispose();
  assert.equal(projector.project({ blocks: [], entityNodes: new Map() }, camera, viewport), null);
});

test('a distance limit hides distant labels and restores nearby labels in flat and torus views', t => {
  const originalProjection = getWorldProjection();
  t.after(() => { setWorldProjection(originalProjection); });
  for (const projection of ['flat', 'torus'] as const) {
    setWorldProjection(projection);
    const { entity, camera } = entityAndCamera();
    t.after(() => entity.dispose());
    const limited = new EntityNameplateProjector(32), regular = new EntityNameplateProjector();
    const viewport = { width: 800, height: 600 }, cameraMatrix = camera.matrixWorld.clone();
    assert.ok(limited.project(entity, camera, viewport), `${projection}: nearby labels are visible`);
    entity.rootGroup.position.z -= 80;
    assert.ok(regular.project(entity, camera, viewport), `${projection}: regular worlds retain distant labels`);
    assert.equal(limited.project(entity, camera, viewport), null, `${projection}: distant labels are hidden`);
    entity.rootGroup.position.z += 80;
    assert.ok(limited.project(entity, camera, viewport), `${projection}: labels reappear immediately on return`);
    assert.deepEqual(camera.matrixWorld, cameraMatrix, 'distance checks must not mutate the rendered camera');
  }
});

test('distance-limited labels project consistently across the periodic world seam', () => {
  const { entity, camera } = entityAndCamera();
  const projector = new EntityNameplateProjector(32);
  const viewport = { width: 800, height: 600 };
  const before = projector.project(entity, camera, viewport)!;
  entity.rootGroup.position.x += TORUS_SIZE_X;
  const after = projector.project(entity, camera, viewport)!;
  assert.ok(Math.abs(before.x - after.x) < 1e-7 && Math.abs(before.y - after.y) < 1e-7);
  entity.dispose();
});

test('moving nested components keep the HUD fixed without scanning voxels or updating child matrices', () => {
  const entity = new Contraption('arm', [0, 3].map(y => ({ localX: 0, localY: y, localZ: 0, size: 1, color: 0xf2a93b })),
    new THREE.Vector3(10, 16, 10), new THREE.Scene(), {
      childEntities: [{ id: 'arm', parentId: 'root', kind: 'child', pivot: [0, 3, 0], blockKeys: [['0', '3', '0']] }]
    });
  const camera = new THREE.PerspectiveCamera(75, 800 / 600, 0.1, 10000);
  camera.position.set(10.5, 20, 25);
  camera.lookAt(10.5, 20, 10.5);
  applyCameraBend(camera);
  camera.updateMatrixWorld(true);
  let scans = 0;
  const iterate = entity.blocks[Symbol.iterator].bind(entity.blocks);
  entity.blocks[Symbol.iterator] = function* () { scans++; yield* iterate(); return undefined; };
  const projector = new EntityNameplateProjector();
  const viewport = { width: 800, height: 600 };
  const before = projector.project(entity, camera, viewport)!;
  let childMatrixUpdates = 0;
  const updateWorldMatrix = entity.meshGroup.updateWorldMatrix.bind(entity.meshGroup);
  entity.meshGroup.updateWorldMatrix = (parents, children) => {
    childMatrixUpdates++;
    updateWorldMatrix(parents, children);
  };
  for (let i = 0; i < 10; i++) assert.ok(projector.project(entity, camera, viewport));
  const arm = entity.entityNodes.get('arm')!;
  arm.group.position.x += 4;
  arm.group.position.y += 2;
  arm.group.rotation.z += Math.PI / 2;
  const after = projector.project(entity, camera, viewport)!;
  assert.deepEqual(after, before, 'component motion must not shift the HUD');
  assert.deepEqual(new EntityNameplateProjector().project(entity, camera, viewport), before,
    'remounting the HUD during animation must keep the same height');
  assert.equal(scans, 0, 'the HUD reuses the height already computed by voxel edits');
  assert.equal(childMatrixUpdates, 0, 'projection only needs the root presentation transform');
  entity.meshGroup.updateWorldMatrix = updateWorldMatrix;
  entity.dispose();
});

test('rotating an entity keeps the HUD vertically above its custom root pivot', () => {
  const { entity, camera } = entityAndCamera();
  const projector = new EntityNameplateProjector();
  const viewport = { width: 800, height: 600 };
  assert.ok(entity.setComponentPivot(entity.rootComponentId, [0.2, 0.1, 0.3], {
    requireStopped: false, allowDynamic: true,
  }).ok);
  const before = projector.project(entity, camera, viewport)!;
  const expected = bendPoint(10.2, 16.6, 10.3, new THREE.Vector3()).project(camera);
  assert.ok(before && Math.abs(before.x - (expected.x + 1) * 400) < 1e-7
    && Math.abs(before.y - (1 - expected.y) * 300) < 1e-7);
  for (const angle of [Math.PI / 4, Math.PI / 2, Math.PI]) {
    entity.rootGroup.rotation.set(angle, angle / 2, angle);
    assert.deepEqual(projector.project(entity, camera, viewport), before,
      'the vertical offset must not rotate with the entity');
  }
  entity.dispose();
});
