import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import * as THREE from 'three/webgpu';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { TerrainDepthPyramid } from '@entropydrop/space-engine/render/TerrainDepthPyramid.ts';
import { TerrainOcclusion } from '../src/engine/render/TerrainOcclusion.ts';
import type { SpaceRenderer } from '../src/engine/render/SpaceRenderer.ts';

test('depth readback from an old camera cannot occlude a new view', async t => {
  const camera = new THREE.PerspectiveCamera();
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const target = new THREE.RenderTarget(16, 16);
  t.after(() => target.dispose());
  const group = new THREE.BundleGroup();
  const texture = { version: 0 };
  const renderer = { xr: { isPresenting: false } } as SpaceRenderer;
  const world = {
    nearTerrainBatches: { getOpaqueGroup: () => group },
    distantSurface: { isEnabled: () => true, handoff: { texture }, voxels: { getMergedBuffersEnabled: () => true } },
  } as unknown as World;
  const tracker = new TerrainOcclusion();
  let finish: () => void;
  Object.defineProperty(tracker, 'capture', { value: () => {
    const pyramid = new TerrainDepthPyramid(Float32Array.of(.5), 16, 16, 16, camera);
    return new Promise(resolve => { finish = () => resolve(pyramid); });
  } });
  const tick = () => tracker.update(renderer, world, camera, target);
  for (let i = 0; i < 30; i++) assert.equal(tick(), null);
  assert.equal(tracker.stats.captures, 1, 'one readback in flight');
  camera.position.x += .01;
  camera.updateMatrixWorld();
  assert.equal(tick(), null);
  finish!();
  await flush();
  assert.equal(tracker.stats.discarded, 1);
  assert.equal(tick(), null);

  for (const invalidate of [
    () => group.needsUpdate = true,
    () => texture.version++,
    () => target.setSize(32, 32),
    () => camera.layers.enable(1),
    () => { camera.fov++; camera.updateProjectionMatrix(); },
    () => tracker.invalidate(),
  ]) {
    for (let i = 0; i < 20; i++) assert.equal(tick(), null);
    finish!();
    await flush();
    assert.ok(tick());
    invalidate();
    assert.equal(tick(), null);
  }
});
