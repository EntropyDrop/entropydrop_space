import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { voxelFaceVisibility, voxelBlockBackFacing, VOXEL_FACE_BLOCK } from '../src/render/VoxelFaceVisibility.ts';
import { bendPoint } from '../src/torus/TorusWorld.ts';

test('flat projection comparisons use flat bounds and normals for culling', () => {
  const faces = { count: 1, offset: new Uint16Array([0, 128, 0]),
    span: new Uint16Array([64, 128]), direction: new Uint8Array([3]) };
  const generator = voxelFaceVisibility(faces, 8192, 1024,
    (x, y, z, out = new THREE.Vector3()) => out.set(x, y, z));
  let step = generator.next(); while (!step.done) step = generator.next();
  const data = step.value;
  assert.deepEqual([...data.slice(0, 3)], [8200, 16, 1028]);
  assert.deepEqual([...data.slice(4, 7)], [0, 1, 0]);
  for (const x of [8192, 8208]) for (const z of [1024, 1032]) {
    assert.ok(Math.hypot(x - data[0], 16 - data[1], z - data[2]) <= data[3]);
  }
  assert.equal(voxelBlockBackFacing(data, 0, 8200, 1016, 1028), false);
  assert.equal(voxelBlockBackFacing(data, 0, 8200, -984, 1028), true);
});

test('packed and attribute bounds preserve fractional rectangles on all six sides', () => {
  const flat = (x: number, y: number, z: number, out = new THREE.Vector3()) => out.set(x, y, z);
  const run = (faces: Parameters<typeof voxelFaceVisibility>[0]) => {
    const it = voxelFaceVisibility(faces, 15872, 1536, flat);
    let output = it.next();
    while (!output.done) output = it.next();
    return output.value;
  };
  for (let dir = 0; dir < 6; dir++) {
    const offset = new Uint16Array([13, 71, 103]), span = new Uint16Array([505, 37]);
    const direction = new Uint8Array([dir]);
    const records = new Uint32Array([offset[0] | (offset[1] << 16), offset[2] | (span[0] << 16), span[1] | (dir << 16), 0]);
    const bounds = run({ count: 1, records });
    assert.deepEqual(bounds, run({ count: 1, offset, span, direction }));
    const axis = dir >> 1, lo = [15872 + 13 / 8, 71 / 8, 1536 + 103 / 8], hi = lo.slice();
    hi[(axis + 1) % 3] += 505 / 8;
    hi[(axis + 2) % 3] += 37 / 8;
    assert.deepEqual([...bounds.slice(0, 3)], lo.map((v, i) => (v + hi[i]) / 2));
    assert.deepEqual([...bounds.slice(8)], [lo[0], hi[0], lo[2], hi[2]]);
    assert.equal(bounds[4 + axis], dir & 1 ? 1 : -1);
    assert.ok(bounds[7] < .001);
  }
});

test('normal cones never reject a front-facing bent triangle, including coarse faces at seams', () => {
  let rejected = 0;
  for (const origin of [[0, 0], [15872, 1536], [7168, 512]]) for (let dir = 0; dir < 6; dir++) {
    const offset = new Uint16Array(VOXEL_FACE_BLOCK * 3), span = new Uint16Array(VOXEL_FACE_BLOCK * 2), direction = new Uint8Array(VOXEL_FACE_BLOCK).fill(dir);
    const triangles: THREE.Vector3[][] = [];
    for (let i = 0; i < VOXEL_FACE_BLOCK; i++) {
      const p = [64 + i % 4 * 8, 64 + (i >> 2) * 8, 64 + i % 4 * 8], axis = dir >> 1, size = i % 3 ? 8 : 64;
      offset.set(p.map(n => n * 8), i * 3); span.set([size * 8, size * 8], i * 2);
      const corners = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
        const q = [...p]; q[(axis + 1) % 3] += ((dir & 1) ? u : 1 - u) * size; q[(axis + 2) % 3] += v * size;
        return bendPoint(q[0] + origin[0], q[1], q[2] + origin[1]);
      });
      triangles.push([corners[0], corners[1], corners[2]], [corners[0], corners[2], corners[3]]);
    }
    const generator = voxelFaceVisibility({ count: VOXEL_FACE_BLOCK, offset, span, direction }, origin[0], origin[1]);
    let output = generator.next(); while (!output.done) output = generator.next();
    const bounds = output.value, center = new THREE.Vector3(bounds[0], bounds[1], bounds[2]);
    for (const triangle of triangles) for (const p of triangle) assert.ok(p.distanceTo(center) <= bounds[3]);
    for (let i = 0; i < 100; i++) {
      const camera = center.clone().add(new THREE.Vector3(Math.sin(i * 1.9), Math.cos(i * .73), Math.cos(i * 1.9)).normalize().multiplyScalar(2000));
      if (!voxelBlockBackFacing(bounds, 0, camera.x, camera.y, camera.z, 18)) continue;
      rejected++;
      for (const [a, b, c] of triangles) {
        const normal = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
        assert.ok(normal.dot(camera.clone().sub(a)) <= -18, 'every removed triangle remains behind its plane throughout the motion guard');
      }
    }
    assert.equal(voxelBlockBackFacing(bounds, 0, center.x, center.y, center.z), false, 'camera-local flattening always retains the block');
  }
  assert.ok(rejected > 100, 'the test exercises actual rejections');
});
