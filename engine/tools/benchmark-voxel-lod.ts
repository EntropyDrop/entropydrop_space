import assert from 'node:assert/strict';
import * as THREE from 'three';
import { TerrainGenerator } from '../src/worldgen/TerrainGenerator.ts';
import { generateVoxelSurfaceZone } from '../src/worldgen/VoxelSurfaceGenerator.ts';
import { DistantVoxelLayer, MAX_VOXEL_LOD_FACES, VOXEL_GPU_BYTES_PER_FACE, voxelFaceBudget } from '../src/render/DistantVoxelLayer.ts';
import { TerrainHandoff } from '../src/render/TerrainHandoff.ts';
import { bendPoint } from '../src/torus/TorusWorld.ts';

// Repeat one actual Aether district across the entire torus. Shared immutable
// sources keep the test bounded while exercising all 128 zones in the renderer.
// This tests global quality/memory pressure, not seed-exact world generation.
const started = performance.now();
const volume = generateVoxelSurfaceZone(new TerrainGenerator(42, 3), 16, 2);
const layer = new DistantVoxelLayer(new TerrainHandoff().texture);
const camera = new THREE.PerspectiveCamera(75, 16 / 9, .1, 32768);
camera.position.copy(bendPoint(8192, 180, 1024));
camera.lookAt(bendPoint(8256, 130, 1050));
camera.updateMatrixWorld();
const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4()
  .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
for (let x = 0; x < 32; x++) for (let z = 0; z < 4; z++) {
  layer.install({ zoneX: x, zoneZ: z, seed: 42, terrainGeneratorVersion: 3,
    sourceTerrainRevision: 0, zoneSizeChunks: 32, samplesPerChunkAxis: 16, sampleSize: 1,
    heightsMicro: new Uint16Array(0), colors: new Uint8Array(0), voxelMips: volume.levels });
}
const screenError = process.argv.includes('--screen-error');
layer.setScreenErrorEnabled(screenError);
const focal = 720 * camera.projectionMatrix.elements[5] / 2;
// Keep the original 16 px^2 quality regression as a stable reference.
const area = 16;
const selectionStarted = performance.now();
layer.updateView(frustum, camera.position, focal, area, 32768);
const stats = { ...layer.group.userData.voxelLodStats };
assert.ok(stats.faces <= MAX_VOXEL_LOD_FACES);
assert.ok(stats.effectiveAreaPx2 <= 24, `Whole-world quality regressed: ${JSON.stringify(stats)}`);
let bytes = 0;
layer.group.traverse(object => {
  if (!object.name.endsWith(':tops')) return; // Exclude the fading overview.
  const geometry = (object as THREE.Mesh).geometry as THREE.InstancedBufferGeometry | undefined;
  if (!geometry?.instanceCount) return;
  for (const attribute of Object.values(geometry.attributes)) {
    if (attribute instanceof THREE.InstancedBufferAttribute) {
      bytes += geometry.instanceCount * attribute.itemSize * attribute.array.BYTES_PER_ELEMENT;
    }
  }
});
// The synchronous reference publishes aligned instance attributes. Report
// the compact offset/span/direction/material/RGB payload separately.
assert.equal(bytes, stats.faces * VOXEL_GPU_BYTES_PER_FACE, 'Unexpected aligned instance buffer size');
function memory(faces: number) {
  return { packedMiB: faces * (6 + 4 + 1 + 1 + 3) / 1048576, alignedMiB: faces * VOXEL_GPU_BYTES_PER_FACE / 1048576 };
}
const selectionMs = performance.now() - selectionStarted;
layer.updateView(new THREE.Frustum(), camera.position, focal, area, 32768);
assert.deepEqual(layer.group.userData.voxelLodStats, stats, 'Turning must not reduce resident quality');
layer.updateView(frustum, camera.position, focal * 4, area, 32768);
assert.ok(layer.group.userData.voxelLodStats.faces <= MAX_VOXEL_LOD_FACES, 'Zoom respects the geometry budget');
layer.updateView(frustum, camera.position, focal, area, 32768);
assert.ok(layer.group.userData.voxelLodStats.effectiveAreaPx2 <= 24 / .65,
  'Quality recovers within the coarsening hysteresis band after pressure ends');
const detailThresholds = [{ areaPx2: area, ...stats }];
for (const areaPx2 of [64, 256]) {
  layer.updateView(frustum, camera.position, focal, areaPx2, 32768);
  const selected = { ...layer.group.userData.voxelLodStats };
  assert.ok(selected.faces < detailThresholds.at(-1)!.faces, `${areaPx2} px^2 must reduce resident geometry`);
  detailThresholds.push({ areaPx2, ...selected });
}
let highDetailBudget;
if (process.argv.includes('--high-detail')) {
  // At 48 budgeted bytes per face the 1 px^2 reference needs about
  // 802 MiB on this fixture. Verify recovery at a feasible 4 px^2 as
  // well as near-full budget use at the more demanding target.
  const select = (target: number, budget = MAX_VOXEL_LOD_FACES) => {
    layer.updateView(frustum, camera.position, focal, target, 32768, budget);
    const result = { ...layer.group.userData.voxelLodStats };
    assert.ok(result.faces <= budget);
    assert.equal(result.requestedAreaPx2, target);
    return result;
  };
  const constrained = select(1);
  const limited = select(4);
  assert.ok(limited.effectiveAreaPx2 > 4);
  const budget = voxelFaceBudget(512);
  const recovered = select(4, budget);
  assert.equal(recovered.effectiveAreaPx2, 4);
  assert.ok(recovered.faces > limited.faces);
  const expanded = select(1, budget);
  assert.ok(expanded.effectiveAreaPx2 < constrained.effectiveAreaPx2);
  assert.ok(expanded.faces > constrained.faces);
  assert.ok(expanded.effectiveAreaPx2 === 1 || expanded.faces >= budget * .98,
    'A relaxed threshold must use at least 98% of the expanded face budget on this fixture');
  highDetailBudget = { constrained, limited, recovered, expanded, ...memory(expanded.faces) };
}
for (let x = 0; x < 32; x++) for (let z = 0; z < 4; z++) layer.removeZone(x, z);
assert.equal(layer.group.children.length, 0);
console.log(JSON.stringify({ ...stats, screenError, ...memory(stats.faces), selectionMs, detailThresholds,
  highDetailBudget, totalSeconds: (performance.now() - started) / 1000 }, null, 2));
