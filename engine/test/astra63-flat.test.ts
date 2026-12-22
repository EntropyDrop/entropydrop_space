import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import {
  bendPoint, bendPointForView, cullChunks, flatViewDistance, getFlatViewWindow,
  getWorldProjection, setTorusViewCorrection, setWorldProjection, TORUS_SIZE_X as X,
  TORUS_SIZE_Z as Z, unbendPointForView, wrapX, wrapZ,
} from '../src/torus/TorusWorld.ts';
import { VoxelLodPlanner, type VoxelLodView } from '../src/render/VoxelLodPlanner.ts';
import { VoxelFaceArena } from '../src/render/VoxelFaceArena.ts';

function withFlatView(check: () => void) {
  const before = getWorldProjection();
  try {
    setWorldProjection('flat');
    check();
  } finally {
    setTorusViewCorrection(null);
    setWorldProjection(before);
  }
}

test('Astra flat view keeps one microcell of separation across all four boundaries and after repeated laps', () => {
  withFlatView(() => {
    const eye = new THREE.Vector3();
    for (const i of [-2, -1, 0, 1, 2]) for (const j of [-1, 0, 1, 2]) {
      for (const side of [-1, 1]) {
        eye.set(i * X + side / 8, 61, j * Z - side / 8);
        setTorusViewCorrection(eye, true);
        const a = bendPointForView(X - .125, 59, Z - .125);
        const b = bendPointForView(0, 59, 0);
        const c = bendPointForView(.125, 59, .125);
        assert.deepEqual(b.toArray(), [i * X, 59, j * Z]);
        assert.deepEqual(b.clone().sub(a).toArray(), [.125, 0, .125]);
        assert.deepEqual(c.clone().sub(b).toArray(), [.125, 0, .125]);
        const pick = unbendPointForView(a.x, a.y, a.z);
        assert.equal(wrapX(pick.x), X - .125);
        assert.equal(wrapZ(pick.z), Z - .125);
        assert.equal(flatViewDistance(eye, new THREE.Vector3(0, 59, 0)), Math.hypot(.125, 2, .125));
      }
    }
  });
});

test('a flat view shifts only projected copies and resets for other maps, previews and Ring', () => {
  withFlatView(() => {
    const eye = new THREE.Vector3(-.01, 58, -.1);
    const p = new THREE.Vector3(X - 4, 58, Z - 3);
    setTorusViewCorrection(eye, true);
    const first = getFlatViewWindow();
    assert.ok(first);
    assert.deepEqual(bendPointForView(p.x, p.y, p.z).toArray(), [-4, 58, -3]);
    assert.deepEqual(bendPoint(p.x, p.y, p.z).toArray(), p.toArray());
    setTorusViewCorrection(eye.set(100, 58, 200), true);
    assert.equal(getFlatViewWindow(), first);
    setTorusViewCorrection(null);
    assert.equal(getFlatViewWindow(), undefined);
    setTorusViewCorrection(eye);
    assert.deepEqual(bendPointForView(p.x, p.y, p.z).toArray(), p.toArray());
    setTorusViewCorrection(eye, true);
    setWorldProjection('torus');
    assert.equal(getFlatViewWindow(), undefined);
    setTorusViewCorrection(eye, true);
    const ring = bendPointForView(p.x, p.y, p.z);
    setTorusViewCorrection(eye);
    assert.deepEqual(bendPointForView(p.x, p.y, p.z), ring);
  });
});

test('opposite terrain and microtile neighbours cast shadows at each flat corner', () => {
  withFlatView(() => {
    const camera = new THREE.PerspectiveCamera(68, 1.8, .1, 180);
    const coords = [[0, 0], [0, 127], [1023, 0], [1023, 127], [512, 64]];
    const chunks = new Map(coords.map(([cx, cz]) => {
      const mesh = new THREE.Group();
      mesh.add(new THREE.Mesh());
      return [cx + ',' + cz, { cx, cz, mesh, getOccupiedYRange: () => ({ min: 55, max: 60 }) }];
    }));
    const micro = new Map([...chunks].map(([key, c]) => {
      const mesh = new THREE.Mesh();
      Object.assign(mesh.userData, { projectionChunkCx: c.cx, projectionChunkCz: c.cz, occupiedMinY: 55, occupiedMaxY: 61 });
      return [key, mesh];
    }));
    for (const x of [1, X - 1]) for (const z of [1, Z - 1]) {
      camera.position.set(x, 62, z);
      camera.updateMatrixWorld();
      setTorusViewCorrection(camera.position, true);
      cullChunks(camera, { chunks, microVoxels: { meshChunks: micro } });
      for (const [key, {mesh}] of chunks) {
        const near = key !== '512,64';
        assert.equal(mesh.visible, near);
        assert.equal(mesh.children[0].castShadow, near);
        assert.equal(micro.get(key)!.visible, near);
        assert.equal(micro.get(key)!.castShadow, near);
      }
    }
  });
});

test('a delayed LOD job uses its recorded flat window even after the main view changes', () => {
  withFlatView(() => {
    const face = new Uint8Array(16), values = new DataView(face.buffer);
    values.setUint16(2, 8, true);
    values.setUint16(6, 8, true);
    values.setUint16(8, 8, true);
    face.set([3, 55, 66, 77, 255], 10);
    const make = () => {
      const planner = new VoxelLodPlanner();
      Array.from(planner.install({ key: '0,0', token: 1, x: 0, z: 0, mips: [
        { cellSize: 1, faces: face }, { cellSize: 64, faces: new Uint8Array(0) },
      ] }));
      return planner;
    };
    setTorusViewCorrection(new THREE.Vector3(X - 1, 32, Z - 1), true);
    const view: VoxelLodView = { projection: 'flat', flatWindow: getFlatViewWindow(), camera: [X - 1, 32, Z - 1],
      focal: 720, area: 16, faceBudget: 1000, hasView: true, distance: 190 };
    setTorusViewCorrection(new THREE.Vector3(8192, 32, 1024), true);
    const visible = (v: VoxelLodView) => Array.from(make().build(v)).some(tile => tile && tile.count > 0);
    assert.equal(visible(structuredClone(view)), true);
    assert.equal(visible({ ...view, flatWindow: undefined }), false);
  });
});

test('GPU face lists retain wrapped blocks and leave coverage and worker bounds in storage space', () => {
  withFlatView(() => {
    const geometry = new THREE.InstancedBufferGeometry();
    const n = 16;
    geometry.instanceCount = n;
    for (const [name, size] of [
      ['voxelOffset', 3], ['voxelSpan', 2], ['voxelDirection', 1], ['voxelEmission', 1], ['color', 4],
    ] as const) geometry.setAttribute(name, new THREE.InstancedBufferAttribute(new Float32Array(n * size).fill(1), size));
    const input = new Float32Array([X - 11, 62, Z - 12, 3, 1, 0, 0, 0, X - 15, X - 6, Z - 15, Z - 6]);
    const before = input.slice();
    Object.assign(geometry.userData, { voxelVisibility: input, voxelProjection: 'flat' });
    const material = new THREE.MeshStandardNodeMaterial(), mesh = new THREE.Mesh(geometry, material);
    Object.assign(mesh.userData, { voxelArenaCompatible: true, opaqueMaterial: material,
      voxelOrigin: new THREE.Vector3(X - 512, 0, Z - 512) });
    const group = new THREE.BundleGroup();
    group.add(mesh);
    const arena = new VoxelFaceArena(group, () =>
      new THREE.Mesh(new THREE.InstancedBufferGeometry(), new THREE.MeshStandardNodeMaterial()));
    const mask = new THREE.DataTexture(new Uint8Array(1024 * 128 * 2), 1024, 128, THREE.RGFormat);
    const frustum = new THREE.Frustum();
    for (const plane of frustum.planes) plane.setComponents(-1, 0, 0, 100);
    const camera = new THREE.Vector3(10, 62, 11);
    try {
      for (const wrap of [false, true, false, true]) {
        setTorusViewCorrection(camera, wrap);
        arena.setView(camera, frustum, mask, true);
        arena.restoreSources();
        arena.sync(Infinity);
        assert.equal(arena.stats.visibleFaces, wrap ? n : 0);
        assert.deepEqual(input, before);
      }
    } finally {
      arena.dispose();
      mask.dispose();
    }
  });
});
