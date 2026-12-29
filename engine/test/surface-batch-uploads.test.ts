import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import Attributes from 'three/src/renderers/common/Attributes.js';
import { AttributeType } from 'three/src/renderers/common/Constants.js';
import { SurfaceBatch } from '../src/render/SurfaceBatch.ts';

test('volumetric batches allocate only visible generations and release leases after the fade', () => {
  for (const fadeFromEmpty of [false, true]) {
    const root = new THREE.Group(), released: number[] = [];
    let allocated = 0;
    const batch = new SurfaceBatch(root, 'voxel', new THREE.Sphere(), side => {
      assert.equal(side, false);
      allocated++;
      const mesh = new THREE.Mesh(new THREE.InstancedBufferGeometry(), new THREE.MeshStandardNodeMaterial());
      mesh.geometry.instanceCount = 0;
      return mesh;
    }, 200, 'voxel');
    const lease = (id: number) => ({ releaseResources: () => released.push(id) });
    try {
      const first = batch.top;
      assert.equal(batch.submitPrepared({}, 1, true, 0, lease(1), fadeFromEmpty), true);
      assert.equal(allocated, fadeFromEmpty ? 2 : 1);
      assert.equal(batch.top === first, !fadeFromEmpty);
      assert.equal(batch.transitioning, fadeFromEmpty);
      assert.equal(root.children.length, 1);
      batch.advance(200);
      const old = batch.top;
      assert.equal(batch.submitPrepared({}, 2, true, 300, lease(2)), true);
      assert.equal(allocated, 2);
      assert.notEqual(batch.top, old);
      // The partner must sort before the first publication even when allocated later.
      assert.ok((batch.top.userData.voxelSourceOrder ?? batch.top.id)
        < (old.userData.voxelSourceOrder ?? old.id));
      assert.equal(root.children.length, 2);
      const active: THREE.Mesh[] = [];
      batch.forEachActiveMesh(mesh => active.push(mesh));
      assert.deepEqual(active, [batch.top, old]);
      batch.advance(400);
      assert.equal(old.userData.terrainCoverage.x, 0.5);
      assert.equal(batch.top.userData.terrainCoverage.y, 0.5);
      assert.deepEqual(released, []);
      batch.advance(500);
      assert.deepEqual(released, [1]);
      assert.deepEqual(root.children, [batch.top]);
      assert.equal(batch.submitPrepared({}, 1, false, 600, lease(3)), true);
      assert.equal(allocated, 2);
      assert.deepEqual(released, [1, 2]);
    } finally { batch.dispose(); }
    assert.deepEqual(released, [1, 2, 3]);
    assert.equal(root.children.length, 0);
  }
});

test('published surface buffers upload only on publication, including reused slots', () => {
  const make = () => new THREE.Mesh(new THREE.InstancedBufferGeometry(), new THREE.MeshStandardNodeMaterial());
  const source = make(), empty = make();
  source.geometry.setAttribute('surfaceHeight', new THREE.InstancedBufferAttribute(new Float32Array([17]), 1));
  const batch = new SurfaceBatch(new THREE.Group(), 'test', new THREE.Sphere(), make);
  let uploads = 0;
  // Exercise the actual WebGPU attribute manager: DynamicDrawUsage bypasses
  // version checks, whereas an explicitly published static buffer uploads once.
  const attributes = new Attributes({
    createAttribute() { uploads++; },
    updateAttribute() { uploads++; },
  } as unknown as ConstructorParameters<typeof Attributes>[0]);
  const render = () => attributes.update(batch.top.geometry.getAttribute('surfaceHeight'), AttributeType.VERTEX);
  try {
    for (const height of [17, 18, 19]) {
      source.geometry.getAttribute('surfaceHeight').setX(0, height);
      batch.submit(source, 0, 1, empty, 0, 0, false);
      const before = uploads;
      render();
      assert.equal(uploads, before + 1, 'a changed snapshot uploads even when a slot is reused');
      assert.equal(batch.top.geometry.getAttribute('surfaceHeight').getX(0), height);
      for (let frame = 0; frame < 120; frame++) render();
      assert.equal(uploads, before + 1, 'stationary frames must not upload the snapshot again');
    }
  } finally {
    batch.dispose(); source.geometry.dispose(); empty.geometry.dispose();
    source.material.dispose(); empty.material.dispose();
  }
});
