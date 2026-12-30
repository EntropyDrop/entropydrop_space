import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { CinematicEffects } from '../src/engine/render/CinematicEffects.ts';
import { DEFAULT_WORLD_LOOK, type WorldLook } from '../src/engine/render/WorldLook.ts';

test('a reused atmosphere restores daylight haze and sun shafts after a custom look', () => {
  const effects = new CinematicEffects();
  const colors = () => [effects.hazeColor, effects.sunHazeColor, effects.shaftColor].map(color => color.value.toArray());
  const customLook: WorldLook = {
    ...DEFAULT_WORLD_LOOK,
    hazeColor: [0.13, 0.048, 0.29],
    sunHazeColor: [0.47, 0.085, 0.23],
    shaftColor: [0.62, 0.15, 0.29],
  };
  effects.setAtmosphere(DEFAULT_WORLD_LOOK);
  const daylight = colors();
  effects.setAtmosphere(customLook);
  colors().forEach((color, i) => assert.notDeepEqual(color, daylight[i]));
  effects.setAtmosphere(DEFAULT_WORLD_LOOK);
  assert.deepEqual(colors(), daylight);
  effects.dispose();
});

test('cinematic buffers follow render resolution and cap HDR allocation while retaining aspect ratio', () => {
  const effects = new CinematicEffects();
  assert.equal(effects.rayTracing, null);
  assert.equal(effects.secondaryTarget.textures.length, 1);
  assert.equal(effects.secondaryTarget.texture.magFilter, THREE.LinearFilter);
  assert.equal(effects.secondaryTarget.texture.minFilter, THREE.LinearFilter);
  effects.setSize(7680, 4320);
  assert.equal(effects.sceneTarget.width, 2560);
  assert.equal(effects.sceneTarget.height, 1440);
  assert.equal(effects.sceneTarget.texture.type, THREE.HalfFloatType);
  assert.equal(effects.sceneTarget.texture.userData.voxelEmissionMask, true);
  assert.ok(effects.bloom.inputNode.isNode);
  assert.ok(effects.sceneTarget.depthTexture);
  assert.equal(effects.atmosphereTarget.depthBuffer, false);
  assert.equal(effects.secondaryTarget.width, 1280);
  assert.equal(effects.secondaryTarget.height, 720);
  effects.setSize(960, 540);
  for (const target of [effects.sceneTarget, effects.atmosphereTarget, effects.displayTarget]) {
    assert.equal(target.width, 960);
    assert.equal(target.height, 540);
  }
  assert.equal(effects.resolution.value.x,960);
  assert.equal(effects.resolution.value.y,540);
  assert.equal(effects.secondaryTarget.width * effects.secondaryTarget.height, 960 * 540 / 4);
  effects.setSecondaryResolutionScale(1);
  assert.equal(effects.secondaryTarget.width, 960);
  assert.equal(effects.secondaryTarget.height, 540);
  effects.setSecondaryResolutionScale(0.5);
  effects.setSize(961, 541);
  assert.equal(effects.secondaryTarget.width, 481);
  assert.equal(effects.secondaryTarget.height, 271);
  effects.dispose();
});

test('only Ultra RT adds one scalar shaft buffer and a disposable voxel texture', () => {
  const effects = new CinematicEffects(true);
  effects.setSize(2560, 1440);
  const secondary = effects.secondaryTarget;
  assert.equal(secondary.width, 1280);
  assert.equal(secondary.height, 720);
  assert.equal(secondary.textures.length, 2);
  assert.equal(secondary.texture.format, THREE.RGBAFormat);
  assert.equal(secondary.texture.magFilter, THREE.NearestFilter);
  assert.equal(secondary.textures[1].format, THREE.RedFormat);
  assert.equal(secondary.textures[1].type, THREE.HalfFloatType);
  assert.equal(secondary.textures[1].magFilter, THREE.LinearFilter);
  let releases = 0;
  effects.rayTracing!.volume.texture.addEventListener('dispose', () => releases++);
  effects.dispose();
  effects.dispose();
  assert.equal(releases, 1);
});

test('leaving cinematic quality disposes all render targets, shaders and bloom buffers once', () => {
  const effects = new CinematicEffects();
  const resources = [effects.sceneTarget, effects.atmosphereTarget, effects.secondaryTarget, effects.displayTarget,
    effects.sceneTarget.depthTexture!, effects.atmosphere, effects.secondary, effects.output,
    (effects.bloom as any)._renderTargetBright, ...(effects.bloom as any)._renderTargetsHorizontal, ...(effects.bloom as any)._renderTargetsVertical];
  const counts = resources.map(() => 0);
  resources.forEach((resource, i) => resource.addEventListener('dispose', () => counts[i]++));
  effects.dispose();
  effects.dispose();
  assert.deepEqual(counts, resources.map(() => 1));
});

test('all HDR stages render in order at every resolution and restore renderer state', () => {
  const effects = new CinematicEffects();
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 10000);
  camera.updateMatrixWorld();
  const sun = new THREE.Vector3(0, 0, -1);
  const up = new THREE.Vector3(0, 1, 0);
  const previousTarget = new THREE.WebGLRenderTarget(1, 1);
  let currentTarget: THREE.WebGLRenderTarget | null = previousTarget;
  const stages: string[] = [];
  const renderer: any = {
    autoClear: false,
    getDrawingBufferSize: (size: THREE.Vector2) => size.set(1280, 720),
    getRenderTarget: () => currentTarget,
    setRenderTarget: (target: THREE.WebGLRenderTarget) => { currentTarget = target; },
    resetState: () => { stages.push('reset'); currentTarget = null; },
    render: (object: THREE.Object3D) => { stages.push(object === scene ? 'scene'
      : currentTarget === effects.secondaryTarget ? 'secondary' : currentTarget === effects.atmosphereTarget ? 'atmosphere' : 'tone-map'); },
  };
  (effects as any).pipeline = { render: () => stages.push('fxaa'), dispose() {} };
  effects.render(renderer, scene, camera, sun, up);
  assert.deepEqual(stages, ['scene', 'secondary', 'atmosphere', 'tone-map', 'fxaa']);
  assert.equal(currentTarget, previousTarget);
  assert.equal(renderer.autoClear, false);
  assert.equal(effects.sunVisibility.value, 1);

  stages.length = 0;
  // Sun parallel to the view plane must never send infinities into the shader.
  effects.render(renderer, scene, camera, new THREE.Vector3(1, 0, 0), up);
  assert.deepEqual(stages, ['scene', 'secondary', 'atmosphere', 'tone-map', 'fxaa']);
  assert.equal(effects.sunVisibility.value, 0);
  assert.ok(Number.isFinite(effects.sunUv.value.x));

  stages.length = 0;
  renderer.getDrawingBufferSize = (size: THREE.Vector2) => size.set(640, 360);
  effects.render(renderer, scene, camera, sun, up);
  assert.deepEqual(stages, ['scene', 'secondary', 'atmosphere', 'tone-map', 'fxaa'],
    'lower resolution must retain all selected effects');
  assert.equal(effects.sceneTarget.width, 640);

  renderer.render = () => { throw new Error('lost render'); };
  assert.throws(() => effects.render(renderer, scene, camera, sun, up), /lost render/);
  assert.equal(currentTarget, previousTarget);
  assert.equal(renderer.autoClear, false);
  effects.dispose();
  previousTarget.dispose();
});
