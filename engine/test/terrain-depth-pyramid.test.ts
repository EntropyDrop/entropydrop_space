import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { setWorldProjection } from '../src/torus/TorusWorld.ts';
import { TerrainDepthPyramid } from '../src/render/TerrainDepthPyramid.ts';

test('near terrain must cover the entire conservative projected rectangle', t => {
  setWorldProjection('flat');
  t.after(() => setWorldProjection('torus'));
  const camera = new THREE.PerspectiveCamera(70, 1, .1, 1000);
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  // Odd tile counts exercise reduction at partial borders.
  const tiles = new Float32Array(17 * 17).fill(.8);
  const pyramid = () => new TerrainDepthPyramid(tiles.slice(), 260, 260, 16, camera);
  const bounds = (x: number, d: number, r = 1) => Float32Array.of(x, 0, -d, r);
  const full = pyramid();
  assert.equal(full.occluded(bounds(0, 100), 0), true);
  assert.equal(full.occluded(bounds(0, 100, 40), 0), true);
  assert.equal(full.occluded(bounds(0, .2, .01), 0), false, 'closer than occluder');
  assert.equal(full.occluded(bounds(0, 1), 0), false, 'intersects near plane');
  assert.equal(full.occluded(bounds(300, 100), 0), false, 'outside screen');
  tiles[8 * 17 + 8] = 1;
  assert.equal(pyramid().occluded(bounds(0, 100), 0), false);
  assert.equal(pyramid().occluded(bounds(0, 100, 40), 0), false, 'coarse mips retain holes');
  tiles.fill(new THREE.Vector3(0, 0, -99.5).project(camera).z);
  assert.equal(pyramid().occluded(bounds(0, 100), 0), false, 'use nearest depth of the box');
  assert.throws(() => new TerrainDepthPyramid(new Float32Array(0), 260, 260, 16, camera));
});
