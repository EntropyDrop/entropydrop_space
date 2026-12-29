import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { NearTerrainBatches } from '@entropydrop/space-engine/render/NearTerrainBatches.ts';
import { installOpaqueTerrainBundles } from '../src/engine/render/OpaqueTerrainBundles.ts';

function fixture(terrain?: THREE.Group) {
  const events: string[] = [], native = {}, data: any = {}, pass: any = {
    renderBundles: [], currentSets: { pipeline: 'old' },
    currentPass: { executeBundles(items: unknown[]) { assert.equal(items.length, 1); events.push('execute'); } },
  };
  const context: any = { id: 1, width: 100, height: 100, sampleCount: 1, textures: [] };
  const group: any = terrain ?? { version: 0, userData: { spaceOpaqueTerrain: true }, set needsUpdate(value: boolean) { if (value) this.version++; } };
  const lights: any = { getCacheKey: () => 1, getLights: () => [] };
  const bundle: any = { bundleGroup: group, camera: {}, renderList: {
    opaque: [{}], transparent: [], transparentDoublePass: [], sort() { events.push('sort'); },
  } };
  const renderer: any = {
    _projectObject(object: any, camera: any) { events.push(`${camera.id}/${object.name}`); },
    _currentRenderContext: context, _currentRenderBundle: null, _bundles: { get: () => native },
    backend: { get: (key: unknown) => key === native ? data : pass, addBundle() {} },
    shadowMap: { enabled: true, type: 1 }, opaque: true, transparent: true, info: { render: { drawCalls: 0, triangles: 0 } },
    _renderBundle() {
      if (data.version !== group.version || !data.renderContexts?.has(context)) {
        events.push('record'); data.version = group.version;
        data.renderContexts ??= new Set(); data.renderContexts.add(context);
        this.info.render.drawCalls += 2; this.info.render.triangles += 20;
      } else events.push('update-uniforms');
      pass.renderBundles.push(native);
    },
    _renderObjects() { events.push('normal-opaque'); },
    _renderTransparents() { events.push('transparent'); },
  };
  assert.equal(installOpaqueTerrainBundles(renderer), true);
  function frame() {
    renderer.info.render.drawCalls = renderer.info.render.triangles = 0;
    renderer._renderBundle(bundle, {}, lights); renderer._renderTransparents();
  }
  return { renderer, frame, events, pass, context, data, bundle, lights, group };
}

test('only the camera that rejected a nearby caster omits it from its color list', () => {
  const { renderer, events } = fixture();
  const chunk = { name: 'terrain', visible: true, userData: { shadowOnlyCamera: 27 } };
  renderer._projectObject(chunk, { id: 27 });
  renderer._projectObject(chunk, { id: 28 });
  renderer._projectObject(chunk, { id: 29 });
  renderer._projectObject({ name: 'avatar', visible: true, userData: {} }, { id: 27 });
  assert.deepEqual(events, ['28/terrain', '29/terrain', '27/avatar']);
});

test('only consecutive changes outside the same color view can reuse its recording', () => {
  const batches = new NearTerrainBatches(new THREE.Group());
  const visible = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
  const caster = new THREE.Mesh();
  caster.visible = false;
  batches.add(visible); batches.add(caster);
  const group = batches.getOpaqueGroup()!;
  const main = fixture(group), preview = fixture(group);
  main.bundle.camera.id = 27; preview.bundle.camera.id = 28;
  main.frame(); preview.frame(); main.frame();
  const draw = (view = main) => {
    view.events.length = 0;
    view.frame();
    return view.events.includes('record');
  };
  const setCaster = (visible: boolean, cameraId?: number) => {
    caster.visible = visible;
    caster.userData.shadowOnlyCamera = cameraId;
    batches.sync(27);
  };
  setCaster(true, 27); setCaster(false); setCaster(true, 27);
  assert.equal(draw(), false);
  assert.deepEqual(main.events, ['update-uniforms', 'execute', 'transparent']);
  assert.equal(draw(preview), true, 'the other camera sees the new caster');

  setCaster(false);
  visible.material.needsUpdate = true;
  batches.sync(27);
  setCaster(true, 27);
  assert.equal(draw(), true, 'a visible material change breaks the sequence');
  setCaster(false); main.context.width++;
  assert.equal(draw(), true, 'a resized target still needs new commands');
  setCaster(true, 27); setCaster(true, 28);
  assert.equal(draw(), true, 'a different camera now rejects the caster');
  setCaster(true, 27); setCaster(true);
  assert.equal(draw(), true, 'a turn brought the caster back into view');
  setCaster(false);
  assert.equal(draw(), true, 'the last submitted list included this draw');
  main.renderer._projectObject = () => {};
  assert.equal(draw(), true, 'changing the projection hook invalidates the cached list');
  setCaster(true, 27);
  assert.equal(draw(), true, 'without the filter this caster belongs to the main list');
});

test('prefetched terrain stages each material in the right view with the normal opaque binding key', () => {
  const { renderer, bundle, group, lights, context, frame } = fixture();
  const root = { visible: false, parent: group };
  const part = { count: 6, materialIndex: 0 };
  const mesh = { userData: { staticTerrainCaster: true }, geometry: { groups: [part,
    { count: 0, materialIndex: 0 }, { count: 6, materialIndex: 1 }] } };
  const slot = { visible: true }, opaque = { visible: true };
  const draw = { mesh, masked: [slot, { visible: true, transparent: true }], opaque };
  const queue = group.userData.terrainPrefetch = { cameraId: 9,
    masked: new Map([[root, draw]]) };
  const calls: unknown[][] = [];
  renderer._createObjectPipeline = (...args: unknown[]) => calls.push(args);
  context.clippingContext = {};
  bundle.camera = { isPerspectiveCamera: true, id: 10 };
  frame();
  assert.equal(queue.masked.size, 1, 'another camera cannot consume the entry');
  bundle.camera.id = 9;
  frame();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], [mesh, slot, {}, bundle.camera, lights, part, context.clippingContext, null]);
  assert.equal(queue.masked.size, 0);
  assert.equal(group.userData.terrainPrefetch.nextOpaque[0], root);
  frame(); frame();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], [mesh, opaque, {}, bundle.camera, lights, null, context.clippingContext, null]);
  assert.equal(root.visible, false);
  assert.deepEqual(renderer.info.render, { drawCalls: 2, triangles: 20 });
});

test('continuous terrain prefetch prepares the prior opaque binding and drops evicted work', () => {
  const batches = new NearTerrainBatches(new THREE.Group());
  batches.add(new THREE.Mesh());
  const { renderer, bundle, frame } = fixture(batches.getOpaqueGroup()!);
  bundle.camera = { isPerspectiveCamera: true, id: 7 };
  const calls: string[] = [];
  renderer._createObjectPipeline = (_mesh: THREE.Mesh, material: THREE.Material) => calls.push(material.name);
  const add = (id: number) => {
    const mesh = new THREE.Mesh();
    mesh.visible = false;
    batches.add(mesh, { mesh, masked: new THREE.MeshBasicMaterial({ name: 'masked' + id }),
      opaque: new THREE.MeshBasicMaterial({ name: 'opaque' + id }) });
    return mesh;
  };
  add(1); const second = add(2); add(3);
  batches.sync(7);
  frame(); frame();
  assert.deepEqual(calls, ['masked1', 'masked2', 'opaque1']);
  batches.remove(second);
  frame(); frame(); frame();
  assert.deepEqual(calls, ['masked1', 'masked2', 'opaque1', 'masked3', 'opaque3']);
});

test('terrain replay updates uniforms, executes before transparency and counts executed draws', () => {
  const f = fixture(); f.frame(); f.frame();
  assert.deepEqual(f.events, ['sort','record','execute','transparent','update-uniforms','execute','transparent']);
  assert.deepEqual(f.renderer.info.render, { drawCalls: 2, triangles: 20 });
  assert.deepEqual(f.group.userData.commandCacheStats, { recordings: 1, replays: 1 });
  assert.deepEqual(f.pass.currentSets, { attributes: {}, bindingGroups: [], pipeline: null, index: null });
  assert.equal(f.pass.renderBundles.length, 0, 'finishRender must not execute terrain twice');
});

test('target, shadow allocation and material generation changes re-record terrain', () => {
  const f = fixture(); f.frame(); f.frame();
  f.context.id++; f.frame();
  f.context.width++; f.frame();
  f.renderer.shadowMap.enabled = false; f.frame();
  f.lights.getLights = () => [{ shadow: { map: { texture: { id: 8 }, width: 1024, height: 1024 } } }]; f.frame();
  f.group.needsUpdate = true; f.frame();
  assert.equal(f.group.userData.commandCacheStats.recordings, 6);
  assert.equal(f.group.userData.commandCacheStats.replays, 1);
});

test('array cameras and override materials use ordinary submission without losing geometry', () => {
  const f = fixture(); f.bundle.camera.isArrayCamera = true; f.frame();
  assert.deepEqual(f.events, ['normal-opaque','transparent']);
  f.events.length = 0; f.bundle.camera.isArrayCamera = false;
  f.renderer._renderBundle(f.bundle, { overrideMaterial: {} }, f.lights);
  assert.deepEqual(f.events, ['normal-opaque']);
  assert.equal(f.group.userData.commandCacheStats, undefined);
  assert.equal(f.group.version, 0, 'shadow override passes must not invalidate the main-camera generation');
});

test('nested shadow passes during recording stay in frame totals without inflating replay counts', () => {
  const f = fixture();
  let shadowDraws = 1;
  f.renderer._renderScene = function() {
    this.info.render.drawCalls += 50;
    this.info.render.triangles += 500;
  };
  const baseRenderBundle = f.renderer._renderBundle;
  // Re-install with _renderScene present so nested renders are tracked.
  const renderer: any = {
    _currentRenderContext: f.context, _currentRenderBundle: null, _bundles: { get: () => f.renderer._bundles.get() },
    backend: f.renderer.backend,
    shadowMap: { enabled: true, type: 1 }, opaque: true, transparent: true, info: { render: { drawCalls: 0, triangles: 0 } },
    _renderScene() {
      this.info.render.drawCalls += 50;
      this.info.render.triangles += 500;
    },
    _renderBundle() {
      if (f.data.version !== f.group.version || !f.data.renderContexts?.has(f.context)) {
        f.data.version = f.group.version;
        f.data.renderContexts ??= new Set(); f.data.renderContexts.add(f.context);
        if (shadowDraws-- > 0) this._renderScene();
        this.info.render.drawCalls += 2; this.info.render.triangles += 20;
      }
      f.pass.renderBundles.push(f.renderer._bundles.get());
    },
    _renderObjects() {},
    _renderTransparents() {},
  };
  assert.equal(typeof baseRenderBundle, 'function');
  assert.equal(installOpaqueTerrainBundles(renderer), true);
  f.data.version = undefined; f.data.spaceContextKey = undefined; f.data.spaceDraws = undefined;
  renderer._renderBundle(f.bundle, {}, f.lights); renderer._renderTransparents();
  assert.deepEqual(renderer.info.render, { drawCalls: 52, triangles: 520 }, 'recording frame includes the shadow pass');
  renderer.info.render.drawCalls = renderer.info.render.triangles = 0;
  renderer._renderBundle(f.bundle, {}, f.lights); renderer._renderTransparents();
  assert.deepEqual(renderer.info.render, { drawCalls: 2, triangles: 20 }, 'replay frame counts only the bundle draws');
});

test('unsupported renderer contracts leave ordinary rendering available', () => {
  assert.equal(installOpaqueTerrainBundles({}), false);
});
