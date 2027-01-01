import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { voxelPlaneLengths, VoxelVisibilityTree } from '../src/render/VoxelVisibilityTree.ts';

function reference(data: Float32Array, camera: THREE.Vector3, frustum: THREE.Frustum, padding: number, angular: number, flattening: boolean) {
  return Uint8Array.from({ length: data.length / 12 }, (_, i) => {
    const at = i * 12, x = camera.x - data[at], y = camera.y - data[at + 1], z = camera.z - data[at + 2];
    const d = Math.sqrt(x*x + y*y + z*z), r = data[at + 3];
    if (flattening && d - r <= 256 + padding) return 0;
    if (data[at+4]*x + data[at+5]*y + data[at+6]*z + d*data[at+7] + r + padding < 0) return 1;
    for (const p of frustum.planes) if (p.normal.x*data[at] + p.normal.y*data[at+1] + p.normal.z*data[at+2] + p.constant < -r-padding-d*angular) return 2;
    return 0;
  });
}

test('hierarchy matches ordered linear visibility through motion, nonunit planes, flattening and projection changes', () => {
  let seed = 4181;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2**32; };
  const data = new Float32Array(8197 * 12);
  for (let i = 0; i < data.length / 12; i++) {
    const coherent = i > 4096;
    data.set([coherent ? i % 64 * 4 - 128 : rand()*4000-2000,
      coherent ? Math.floor(i/64)*2-128 : rand()*400-200, coherent ? -600 : rand()*4000-2000,
      coherent ? 2.5 : rand()*80, coherent ? 0 : rand()*2-1, coherent ? 0 : rand()*2-1,
      coherent ? 1 : rand()*2-1, coherent ? .01 : rand()*2, 0, 0, 0, 0], i*12);
  }
  const tree = new VoxelVisibilityTree(data), distances = new Float64Array(data.length/12), facing = new Uint8Array(distances.length);
  const camera = new THREE.PerspectiveCamera(), frustum = new THREE.Frustum();
  const lengths = new Float64Array(6);
  for (let frame = 0; frame < 240; frame++) {
    const position = Math.floor(frame/3);
    if (frame % 3 === 0) camera.position.set(rand()*2000-1000, rand()*400-200, rand()*2000-1000);
    camera.rotation.set(rand()*2-1, rand()*6, 0);
    camera.fov = 30 + rand()*100; camera.aspect = .5+rand()*2; camera.far = frame%11 ? 10000 : 600;
    camera.updateProjectionMatrix(); camera.updateMatrixWorld();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    if (frame%7 === 0) { frustum.planes[0].normal.multiplyScalar(3); frustum.planes[0].constant *= 3; }
    if (frame%13 === 0) frustum.planes[1].setComponents(0,0,0,-.2);
    // Keep position-dependent parameters stable within each rotation group.
    const flattening = position%2 === 0, padding = position%3 ? 34 : .01, angular = position%3 ? .121 : .000002;
    assert.deepEqual(tree.select(camera.position, frustum, padding, angular, flattening, position, distances, facing).map(reason => Number(reason !== 0)),
      reference(data, camera.position, frustum, padding, angular, flattening).map(reason => Number(reason !== 0)), `frame ${frame}`);
    const prefix = new Uint32Array(distances.length + 1);
    for (let i = 0; i < distances.length; i++) prefix[i + 1] = prefix[i] + Number((i + frame) % 7 === 0);
    voxelPlaneLengths(frustum, lengths);
    tree.select(camera.position, frustum, padding, angular, flattening, position, distances, facing, prefix, lengths);
    const expected = Array.from(reference(data, camera.position, frustum, padding, angular, flattening), (reason, i) => ({reason, i}))
      .filter(({reason, i}) => reason === 0 && prefix[i + 1] === prefix[i]).map(({i}) => i);
    assert.deepEqual(Array.from(tree.selected.subarray(0, tree.count)), expected, `ordered covered selection ${frame}`);
    assert.equal(tree.back + tree.outside + tree.count, distances.length - prefix[distances.length]);
  }
});

test('node bounds enclose every block at least as widely as exact lengths would', () => {
  let seed = 11; const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (const count of [1, 17, 33, 1000]) {
    const data = new Float32Array(count * 12);
    for (let i = 0; i < count; i++) {
      const nx = random() * 2 - 1, ny = random() * 2 - 1, nz = random() * 2 - 1, l = Math.hypot(nx, ny, nz) || 1;
      data.set([random() * 20000, random() * 256, random() * 2000, random() * 20, nx / l, ny / l, nz / l, random(), 5, 6, 5, 6], i * 12);
    }
    const tree = new VoxelVisibilityTree(data) as unknown as { nodes: { x: number; y: number; z: number; radius: number; ax: number; ay: number; az: number;
      axisDeviation: number; coneDeviation: number; normalLength: number; deviation: number; start: number; end: number }[] };
    for (const node of tree.nodes) for (let i = node.start; i < node.end; i++) {
      const at = i * 12, d = data.subarray(at, at + 12);
      assert.ok(node.radius >= Math.hypot(node.x - d[0], node.y - d[1], node.z - d[2]) + d[3] + .001);
      const deviation = Math.hypot(d[4] - node.ax, d[5] - node.ay, d[6] - node.az);
      assert.ok(node.axisDeviation >= deviation);
      assert.ok(node.coneDeviation >= deviation + d[7]);
      assert.ok(node.normalLength >= Math.hypot(d[4], d[5], d[6]));
      assert.ok(node.deviation >= d[7]);
    }
  }
});

test('cached rejection retests the separating plane with the new motion and deformation margins', () => {
  const tree = new VoxelVisibilityTree(new Float32Array([0, 0, 0, 3, 0, 1, 0, .01, 0, 4, 0, 4]));
  const camera = new THREE.Vector3(0, 0, 500);
  const frustum = new THREE.Frustum();
  for (const p of frustum.planes) p.setComponents(0, 1, 0, 500);
  const edge = frustum.planes[2].setComponents(2, 0, 0, -40);
  const lengths = voxelPlaneLengths(frustum, new Float64Array(6));
  const outside = (padding = 2, angular = .01, offset = 0) =>
    tree.stillOutside(camera, frustum, padding, angular, lengths, offset);
  assert.equal(outside(), false);
  tree.select(camera, frustum, 2, .01, true, 0, new Float64Array(1), new Uint8Array(1), undefined, lengths, 0);
  assert.equal(tree.count, 0);
  assert.equal(outside(), true);
  assert.equal(outside(36), false);
  assert.equal(outside(2, .1), false);
  camera.z = 100;
  assert.equal(outside(2, .01, 0), true);
  assert.equal(outside(2, .01, 20), false);
  edge.constant = -6;
  assert.equal(outside(), false);
  edge.constant = 40;
  tree.select(camera, frustum, 2, .01, true, 1, new Float64Array(1), new Uint8Array(1), undefined, lengths, 0);
  assert.equal(tree.count, 1);
  edge.constant = -40;
  assert.equal(outside(), false, 'a visible query cleared the old rejection');
});
