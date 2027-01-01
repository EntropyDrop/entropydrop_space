import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import { VoxelFaceArena, type VoxelFaceMesh } from '../src/render/VoxelFaceArena.ts';
import { voxelBlockBackFacing } from '../src/render/VoxelFaceVisibility.ts';
import { TerrainHandoff } from '../src/render/TerrainHandoff.ts';
import { applyCameraBend, bendTorusPoint, projectBentPointForView, setTorusViewCorrection, setWorldProjection, torusViewOffsetBound } from '../src/torus/TorusWorld.ts';

function source(count: number, x: number): VoxelFaceMesh {
  const geometry = new THREE.InstancedBufferGeometry();
  const offset = new Float32Array(count * 3), span = new Float32Array(count * 2), color = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) { offset.set([i, 16, 24], i * 3); span.set([8, 16], i * 2); color.set([17, 128, 255, 255], i * 4); }
  for (const [name, array, size, normalized] of [
    ['voxelOffset', offset, 3, false], ['voxelSpan', span, 2, false],
    ['voxelDirection', new Float32Array(count).fill(5), 1, false],
    ['voxelEmission', new Float32Array(count).fill(1), 1, false], ['color', color, 4, true],
  ] as const) geometry.setAttribute(name, new THREE.InstancedBufferAttribute(array, size, normalized));
  geometry.instanceCount = count;
  const material = new THREE.MeshStandardNodeMaterial(), mesh = new THREE.Mesh(geometry, material);
  mesh.userData.voxelArenaCompatible = true; mesh.userData.opaqueMaterial = material; mesh.userData.voxelOrigin = new THREE.Vector3(x, 0, -512);
  return mesh;
}
const make = () => new THREE.Mesh(new THREE.InstancedBufferGeometry(), new THREE.MeshStandardNodeMaterial());
function settle(arena: VoxelFaceArena) {
  for (let i = 0; i < 100; i++) { arena.restoreSources(); arena.sync(Infinity); if (!arena.hasPendingWork) return; }
  assert.fail('arena did not settle');
}
const snapshot = (mesh: VoxelFaceMesh) => Object.fromEntries(Object.entries(mesh.geometry.attributes)
  .map(([name, attribute]) => [name, Array.from(attribute.array)]));

test('zone maps preserve first and last lanes, full 1M addresses, tails and foreign origins', () => {
  const group = new THREE.BundleGroup(), arena = new VoxelFaceArena(group, () => {
    const draw = make();
    draw.userData.voxelArenaProgram = 'natural';
    return draw;
  }, 1 << 20);
  arena.setZoneMapsEnabled(true);
  const add = (count: number, x: number, z: number) => {
    const mesh = make();
    mesh.userData.voxelArenaCompatible = true; mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.voxelOrigin = new THREE.Vector3(x, 0, z);
    mesh.geometry.instanceCount = count;
    mesh.geometry.userData.voxelArenaRecords = new Uint32Array(count * 4);
    group.add(mesh);
  };
  try {
    add(1, 0, 0);
    add(262144 - 16, 512, 0);
    add(262144, 1024, 512);
    add(262144, 1536, 1024);
    add(262144 - 3, 31 * 512, 3 * 512);
    settle(arena);
    const page = arena.pages[0];
    assert.equal(arena.pages.length, 1);
    const words = page.map.array;
    assert.ok(words instanceof Uint32Array);
    assert.equal(words.byteLength, 65536 * 4);
    assert.equal(words[0], 0, 'zero is a valid one-face block');
    assert.equal(words[1] & 15, 15);
    const last = words[65535];
    assert.equal(last >> 25, 3);
    assert.equal((last >> 20) & 31, 31);
    assert.equal(last & 0xffff0, 1048560);
    assert.equal((last & 15) + 1, 13);
    arena.setZoneMapsEnabled(false); settle(arena);
    assert.deepEqual(Array.from(page.map.array.slice(-8, -3)), [1048560, 13, 15872, 0, 1536]);
    arena.setZoneMapsEnabled(true); settle(arena);
    assert.deepEqual(page.map.array, words);
    add(3, 1024, 512); settle(arena);
    const spill = arena.pages[1];
    assert.equal(spill.data.count, 1 << 19);
    assert.equal(spill.map.count, 1 << 15);
    assert.equal(spill.map.array[0], (1 << 25) | (2 << 20) | 2);
    assert.equal(page.mesh.material.customProgramCacheKey(), spill.mesh.material.customProgramCacheKey());
    add(3, 512.25, -512); settle(arena);
    assert.ok(arena.pages[2].map.array instanceof Float32Array);
    assert.deepEqual(Array.from(arena.pages[2].map.array.slice(0, 5)), [0, 3, 512.25, 0, -512]);
  } finally { arena.dispose(false); }
});

test('an unaligned origin cannot reuse a partially empty packed page', () => {
  const group = new THREE.BundleGroup(), arena = new VoxelFaceArena(group, make);
  const first = source(17, 0), other = source(7, 0);
  first.userData.voxelOrigin.set(512, 0, 512);
  other.userData.voxelOrigin.set(512, -1.25, 512);
  first.userData.voxelTile = other.userData.voxelTile = 17;
  arena.setZoneMapsEnabled(true);
  group.add(first, other);
  try {
    settle(arena);
    assert.deepEqual(arena.pages.map(p => p.map.itemSize), [1, 4]);
    assert.deepEqual(Array.from(arena.pages[1].map.array.slice(0, 5)), [0, 7, 512, -1.25, 512]);
  } finally { arena.dispose(); }
});

test('larger shared pages reduce draw boundaries and retain all packed face records', () => {
  const run = (capacity:number) => {
    const group=new THREE.BundleGroup(), meshes=[source(100000,0),source(100000,128),source(100000,256)];
    meshes.forEach((mesh,j)=>{
      mesh.userData.voxelTile=j;
      const p=mesh.geometry.getAttribute('voxelOffset');for(let i=0;i<p.count;i++)p.setX(i,i%256);
      group.add(mesh);
    });
    const arena=new VoxelFaceArena(group,make,capacity);settle(arena);
    const result={faces:arena.stats.residentFaces,draws:arena.stats.draws,pages:arena.stats.pages};arena.dispose();
    for(const mesh of meshes)for(const i of [0,255,99999]){
      assert.equal(mesh.geometry.getAttribute('voxelOffset').getX(i),i%256);
      assert.equal(mesh.geometry.getAttribute('color').array[i*4],17);
      assert.equal(mesh.geometry.getAttribute('voxelDirection').getX(i),5);
    }
    return result;
  };
  assert.deepEqual(run(256*1024),{faces:300000,draws:2,pages:2});
  assert.deepEqual(run(1024*1024),{faces:300000,draws:1,pages:1});
});

test('pages of a named program share one compiled program and resolve their own storage per draw', () => {
  const group = new THREE.BundleGroup(), meshes = [source(100000, 0), source(100000, 128), source(100000, 256)];
  meshes.forEach((mesh, j) => { mesh.userData.voxelTile = j; group.add(mesh); });
  const named = () => {
    const mesh = make(); mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial();
    mesh.userData.voxelArenaProgram = 'test';
    return mesh;
  };
  const arena = new VoxelFaceArena(group, named);
  try {
    settle(arena);
    assert.equal(arena.pages.length, 2);
    const [a, b] = arena.pages;
    assert.notEqual(a.mesh.material, b.mesh.material, 'pages keep their own material lifetime');
    assert.equal(a.mesh.material.customProgramCacheKey(), b.mesh.material.customProgramCacheKey());
    assert.equal(a.mesh.userData.maskedMaterial.customProgramCacheKey(), b.mesh.userData.maskedMaterial.customProgramCacheKey());
    assert.notEqual(a.mesh.material.customProgramCacheKey(), a.mesh.userData.maskedMaterial.customProgramCacheKey());
    for (const page of arena.pages) for (const run of page.runs) {
      assert.equal(run.userData.voxelArenaPage, page, 'every draw names the page whose buffers it reads');
      assert.doesNotThrow(() => JSON.stringify(run.userData), 'the page link stays out of userData cloning');
    }
    const other = new VoxelFaceArena(new THREE.BundleGroup(), named);
    const foreign = (other as any).createDrawingMesh(a.data, a.map, false);
    assert.notEqual(foreign.material.customProgramCacheKey(), a.mesh.material.customProgramCacheKey(), 'arenas never share programs');
    const layout = a.mesh.material.customProgramCacheKey();
    arena.setPackedVaryingsEnabled(false);
    assert.notEqual(arena.pages[0].mesh.userData.opaqueMaterial.customProgramCacheKey(), layout, 'a layout switch is a different program');
    arena.setPackedVaryingsEnabled(true);
    foreign.geometry.dispose(); other.dispose();
  } finally { arena.dispose(); }
  const plain = new VoxelFaceArena(new THREE.BundleGroup(), make);
  const mesh = (plain as any).createDrawingMesh(new THREE.StorageBufferAttribute(new Uint32Array(64), 4),
    new THREE.StorageBufferAttribute(new Float32Array(32), 4), false);
  assert.equal(Object.prototype.hasOwnProperty.call(mesh.material, 'customProgramCacheKey'), false,
    'an unnamed make keeps one program per page');
  plain.dispose();
});

test('larger pages reject compact Float32 maps that cannot represent their face addresses', () => {
  const arena=new VoxelFaceArena(new THREE.BundleGroup(),make,1024*1024);
  assert.throws(()=>arena.setCompactMapsEnabled(true),/exact Float32/);arena.dispose();
});

test('baked directions, atlas descriptors and layer maps survive arena retirement', () => {
  const group=new THREE.BundleGroup(), mesh=source(32,0);
  (mesh.geometry.getAttribute('voxelDirection').array as Float32Array).fill(131);
  mesh.geometry.userData.voxelBakeLayer=9;
  const original=snapshot(mesh);group.add(mesh);const arena=new VoxelFaceArena(group,make);
  settle(arena);const map=arena.pages[0].map.array;
  assert.equal(map[5],9);assert.equal(map[13],9);
  arena.dispose();assert.deepEqual(snapshot(mesh),original);assert.equal(mesh.geometry.userData.voxelBakeLayer,9);
});

test('unified texture pages retain distinct ordinary and baked layer descriptors', () => {
  const group=new THREE.BundleGroup(), a=source(32,0), b=source(32,128);
  (b.geometry.getAttribute('voxelDirection').array as Float32Array).fill(131);b.geometry.userData.voxelBakeLayer=7;
  a.userData.voxelTile=0;b.userData.voxelTile=1;group.add(a,b);
  const beforeA=snapshot(a),beforeB=snapshot(b),arena=new VoxelFaceArena(group,make,1024*1024,true);settle(arena);
  assert.equal(arena.pages.length,1);assert.equal(arena.pages[0].baked,true);assert.equal(arena.stats.draws,1);
  assert.deepEqual([0,1,2,3].map(i=>arena.pages[0].map.array[i*8+5]),[0,0,7,7]);
  arena.dispose();assert.deepEqual(snapshot(a),beforeA);assert.deepEqual(snapshot(b),beforeB);
});

for (const cached of [true, false]) test(`optional torus backfaces restore stationary maps and survive projection/fade changes (cached=${cached})`, () => {
  const group = new THREE.BundleGroup(), mesh = source(32, 0), bounds = new Float32Array(24);
  for (const [block, z] of [0, 1024].entries()) {
    const p = bendTorusPoint(0, 16, z);
    bounds.set([p.x, p.y, p.z, 20, 0, 0, 0, 2, -8, 8, z - 8, z + 8], block * 12);
  }
  mesh.geometry.userData.voxelVisibility = bounds; group.add(mesh);
  const arena = new VoxelFaceArena(group, make), camera = bendTorusPoint(8192, 180, 1024);
  arena.setViewOptimizationsEnabled(cached);
  const frustum = new THREE.Frustum(); frustum.planes.forEach(p => p.setComponents(0, 0, 0, 1));
  const coverage = new THREE.DataTexture(new Uint8Array(1024 * 128 * 2), 1024, 128, THREE.RGFormat);
  const tick = () => { arena.setView(camera, frustum, coverage, true); arena.restoreSources(); arena.sync(Infinity); };
  try {
    setWorldProjection('torus'); tick();
    assert.equal(arena.stats.visibleFaces, 32, 'default is unchanged');
    const original = Array.from(arena.pages[0].map.array), resident = arena.stats.residentFaces;
    assert.equal((arena as any).surfaceProxies.has(bounds), false, 'off creates no coefficients');
    arena.setTorusBackfaceCullingEnabled(true); tick();
    assert.equal(arena.stats.visibleFaces, 16);
    assert.equal(arena.pages[0].map.array[0], 16, 'the opposite inner wall remains');
    assert.equal(arena.stats.residentFaces, resident);
    const version = arena.pages[0].map.version;
    arena.setTorusBackfaceCullingEnabled(true); tick();
    assert.equal(arena.pages[0].map.version, version, 'same choice keeps the draw map');
    setWorldProjection('flat'); tick(); assert.equal(arena.stats.visibleFaces, 32);
    setWorldProjection('torus'); tick(); assert.equal(arena.stats.visibleFaces, 16);
    camera.copy(bendTorusPoint(0, 180, 0)); tick();
    assert.equal(arena.pages[0].map.array[0], 0, 'classification follows the camera');
    mesh.userData.terrainCoverage = new THREE.Vector2(.2, 1); tick();
    assert.equal(mesh.visible, true, 'fading sources retain the ordinary path');
    assert.ok(mesh.geometry.getAttribute('voxelOffset'));
    mesh.userData.terrainCoverage.set(0, 1); camera.copy(bendTorusPoint(8192, 180, 1024)); tick();
    assert.equal(arena.stats.visibleFaces, 16);
    arena.setTorusBackfaceCullingEnabled(false); tick();
    assert.equal(arena.stats.visibleFaces, 32);
    assert.deepEqual(Array.from(arena.pages[0].map.array), original, 'off restores the full map without moving');
    assert.equal((arena as any).surfaceProxies.has(bounds), false, 'off releases coefficients');
  } finally { arena.dispose(); coverage.dispose(); setWorldProjection('torus'); }
});

test('a late fade partner stays beside its tile in incremental and full draw lists', () => {
  const group = new THREE.BundleGroup(), arena = new VoxelFaceArena(group, make);
  const a = source(8, 0), b = source(8, 16), partner = source(8, 0);
  a.userData.voxelSourceOrder = a.id + 0.5;
  partner.userData.voxelSourceOrder = a.id;
  const order = () => (arena as any).sources.map((mesh: VoxelFaceMesh) => mesh.id);
  try {
    group.add(a, b);
    settle(arena);
    group.add(partner);
    settle(arena);
    assert.deepEqual(order(), [partner.id, a.id, b.id]);
    assert.ok(partner.renderOrder < a.renderOrder && a.renderOrder < b.renderOrder);
    arena.incrementalMaintenance = false;
    settle(arena);
    assert.deepEqual(order(), [partner.id, a.id, b.id]);
    arena.incrementalMaintenance = true;
    group.remove(a);
    settle(arena);
    assert.deepEqual(order(), [partner.id, b.id]);
  } finally { arena.dispose(); }
});

test('visibility-only updates reuse membership and residency while additions and disposal force maintenance', () => {
  const group = new THREE.BundleGroup(), a = source(65, 0), b = source(64, 512);
  group.add(a, b); const arena = new VoxelFaceArena(group, make);
  try {
    settle(arena);
    const passes = arena.stats.maintenancePasses, lists = arena.stats.sourceListBuilds;
    const resident = arena.stats.residentFaces, bytes = arena.stats.bytes;
    for (let i = 0; i < 10; i++) {
      arena.restoreSources(); const visible = i % 2 === 0; b.visible = visible; arena.sync(Infinity, undefined, true);
      assert.equal(arena.stats.visibleFaces, visible ? 129 : 65);
    }
    assert.equal(arena.stats.maintenancePasses, passes); assert.equal(arena.stats.sourceListBuilds, lists);
    assert.equal(arena.stats.residentFaces, resident); assert.equal(arena.stats.bytes, bytes);
    arena.restoreSources(); b.visible = true;
    const c = source(32, 1024); group.add(c); arena.sync(Infinity, undefined, true);
    assert.equal(arena.stats.residentFaces, 161); assert.equal(arena.stats.sourceListBuilds, lists + 1);
    arena.restoreSources(); a.geometry.dispose(); a.geometry = source(17, 0).geometry;
    arena.sync(Infinity, undefined, true); assert.equal(arena.stats.residentFaces, 113);
    arena.restoreSources(); arena.incrementalMaintenance = false; arena.sync(Infinity, undefined, true);
    const reference = arena.pages.map(page => Array.from(page.map.array));
    arena.restoreSources(); arena.incrementalMaintenance = true; arena.sync(Infinity, undefined, true);
    assert.deepEqual(arena.pages.map(page => Array.from(page.map.array)), reference);
  } finally { arena.dispose(); }
});

test('bounded publication releases duplicate attributes and reconstructs all face data exactly', () => {
  const group = new THREE.BundleGroup(), a = source(10000, 16384), b = source(63, -512);
  group.add(b,a); const before = snapshot(a), arena = new VoxelFaceArena(group, make);
  try {
    arena.sync(Infinity,128); assert.equal(arena.stats.copyFaces,128); assert.equal(arena.hasPendingWork,true);
    assert.ok(a.geometry.getAttribute('voxelOffset')); assert.equal(a.visible,true);
    settle(arena); assert.equal(arena.stats.visibleFaces,10063); assert.equal(arena.stats.paddedFaces,10064);
    assert.equal(arena.stats.draws,1); assert.equal(a.geometry.getAttribute('voxelOffset'),undefined);
    assert.equal(arena.stats.releasedSourceBytes,10063*32);
    const page=arena.pages[0], version=page.map.version, dataVersion=page.data.version;
    assert.equal(page.map.usage,THREE.StaticDrawUsage);
    arena.restoreSources(); arena.sync(); assert.equal(page.map.version,version); assert.equal(page.data.version,dataVersion);
    arena.restoreSources(); a.visible=false; arena.sync(); assert.equal(arena.stats.visibleFaces,63);
    assert.equal(page.data.version,dataVersion); arena.dispose(); assert.deepEqual(snapshot(a),before);
    assert.equal(a.visible,false); assert.equal(b.visible,true);
  } finally { arena.dispose(); }
  assert.deepEqual(group.children,[b,a]);
});

test('unmerged draws split runs to preserve coplanar ordering', () => {
  const group=new THREE.BundleGroup(), a=source(64,0), middle=source(64,512), b=source(64,1024);
  middle.material=new THREE.MeshStandardNodeMaterial(); group.add(b,middle,a);
  const arena=new VoxelFaceArena(group,make);
  try {
    settle(arena); const runs=arena.pages.flatMap(page=>page.runs).filter(mesh=>mesh.visible);
    assert.deepEqual(runs.map(mesh=>mesh.renderOrder),[a.id,b.id]); assert.equal(middle.renderOrder,middle.id);
    assert.equal(runs[0].userData.voxelArenaBase,0); assert.equal(runs[1].userData.voxelArenaBase,4);
    arena.restoreSources(); middle.visible=false; arena.sync(); assert.equal(arena.stats.draws,1); assert.equal(runs[1].visible,false);
  } finally { arena.dispose(); }
  assert.equal(middle.renderOrder,0);
});

test('visibility-only syncs still retire residents whose fade coverage, material or count changed', () => {
  const group = new THREE.BundleGroup(), a = source(64, 0), b = source(64, 512);
  const coverage = new THREE.Vector2(0, 1); a.userData.terrainCoverage = coverage;
  group.add(a, b); const before = snapshot(a), arena = new VoxelFaceArena(group, make);
  try {
    settle(arena);
    const passes = arena.stats.maintenancePasses;
    arena.restoreSources(); arena.sync(Infinity, undefined, true);
    assert.equal(arena.stats.maintenancePasses, passes, 'an unchanged frame skips maintenance');
    // A fading generation keeps its scene membership; only its coverage moves.
    arena.restoreSources(); coverage.set(0.25, 1); arena.sync(Infinity, undefined, true);
    assert.equal(arena.stats.maintenancePasses, passes + 1);
    assert.deepEqual(snapshot(a), before, 'the fading source draws itself again');
    assert.equal(a.visible, true); assert.equal(arena.stats.residentFaces, 64);
    coverage.set(0, 1); settle(arena); assert.equal(arena.stats.residentFaces, 128);
    arena.restoreSources(); b.material = new THREE.MeshStandardNodeMaterial(); arena.sync(Infinity, undefined, true);
    assert.equal(b.visible, true); assert.equal(arena.stats.residentFaces, 64);
    b.material = b.userData.opaqueMaterial; settle(arena);
    arena.restoreSources(); b.geometry.instanceCount = 0; arena.sync(Infinity, undefined, true);
    assert.equal(arena.stats.residentFaces, 64);
  } finally { arena.dispose(); }
});

test('fades restore attributes, replacements invalidate records, removed ranges are reused', () => {
  const group=new THREE.BundleGroup(), a=source(64,0), b=source(64,512); group.add(a,b);
  const before=snapshot(a), arena=new VoxelFaceArena(group,make);
  try {
    settle(arena); const page=arena.pages[0]; arena.restoreSources(); a.material=new THREE.MeshStandardNodeMaterial(); arena.sync();
    assert.deepEqual(snapshot(a),before); assert.equal(a.visible,true); assert.equal(arena.stats.visibleFaces,64);
    a.material=a.userData.opaqueMaterial; settle(arena); assert.equal(arena.pages[0],page);
    arena.restoreSources(); const replacement=source(65,0); a.geometry.dispose(); a.geometry=replacement.geometry;
    settle(arena); assert.equal(arena.stats.visibleFaces,129);
    arena.restoreSources(); group.remove(a); arena.sync(); assert.equal(arena.stats.residentFaces,64);
    const c=source(64,1024); group.add(c); settle(arena); assert.equal(arena.pages.length,1);
    group.remove(b,c); arena.restoreSources(); arena.sync(); assert.equal(arena.pages.length,0);
  } finally { arena.dispose(); }
});

test('updates during partial publication never replace visible sources early', () => {
  const group=new THREE.BundleGroup(), a=source(8000,0); group.add(a); const arena=new VoxelFaceArena(group,make);
  try {
    arena.sync(Infinity,128); a.geometry.getAttribute('voxelOffset').setX(0,42); a.geometry.getAttribute('voxelOffset').needsUpdate=true;
    settle(arena); arena.dispose(); assert.equal(a.geometry.getAttribute('voxelOffset').getX(0),42);
  } finally { arena.dispose(); }
});

test('coarse clocks cannot starve the last pending source behind settled entries', t => {
  const group = new THREE.BundleGroup(), a = source(64, 0); group.add(a);
  const arena = new VoxelFaceArena(group, make);
  try {
    settle(arena);
    const b = source(8000, 512); group.add(b);
    let clock = 0;
    t.mock.method(performance, 'now', () => ++clock);
    arena.restoreSources(); arena.sync(.75);
    assert.equal(arena.stats.copyFaces, 4096, 'one bounded slice must publish even with 1ms clock ticks');
    assert.equal(arena.hasPendingWork, true);
    arena.restoreSources(); arena.sync(.75);
    assert.equal(arena.hasPendingWork, false);
    assert.equal(b.geometry.getAttribute('voxelOffset'), undefined);
  } finally { arena.dispose(); }
});

test('retirement notifies renderers before deleting attributes; storage is disposed exactly once', () => {
  const group=new THREE.BundleGroup(), a=source(65,0); group.add(a); const arena=new VoxelFaceArena(group,make), deleted:unknown[]=[];
  let retired=0; a.geometry.addEventListener('dispose',()=>{if(a.geometry.getAttribute('voxelOffset'))retired++;});
  settle(arena); assert.equal(retired,1); const page=arena.pages[0];
  const renderer={_attributes:{delete(attribute:unknown){deleted.push(attribute);}}};
  for(let i=0;i<2;i++)page.mesh.onBeforeRender(renderer as any,null as any,null as any,page.mesh.geometry,page.mesh.material,null as any);
  arena.dispose(); arena.dispose(); assert.deepEqual(deleted,[page.data,page.map]);
});

test('permanent teardown does not reconstruct discarded source buffers', () => {
  const group=new THREE.BundleGroup(),a=source(65,0);group.add(a);
  const arena=new VoxelFaceArena(group,make);settle(arena);arena.dispose(false);
  assert.equal(arena.pages.length,0);assert.equal(a.geometry.getAttribute('voxelOffset'),undefined);
});

test('incremental source order matches a fresh sort after re-entry, simultaneous changes and growth', () => {
  const group = new THREE.BundleGroup();
  const meshes = Array.from({ length: 92 }, (_, i) => source(4, i * 16));
  group.add(meshes[50], meshes[35]);
  const arena = new VoxelFaceArena(group, make);
  const verify = () => {
    arena.restoreSources();
    arena.sync(Infinity, Infinity, false, true);
    const expected = meshes.filter(m => m.parent === group);
    assert.deepEqual((arena as any).sources.map((mesh: VoxelFaceMesh) => mesh.id), expected.map(mesh => mesh.id));
    assert.equal(arena.stats.sourceDraws, expected.length);
  };
  try {
    verify();
    group.add(meshes[2], meshes[90], meshes[39]);
    group.remove(meshes[50]);
    group.add(meshes[50]);
    verify();
    group.remove(meshes[35], meshes[2]);
    group.add(meshes[42], meshes[4]);
    verify();
    // The removed resident released its CPU attributes on adoption. Re-entry
    // supplies a new generation of faces on the same mesh.
    meshes[35].geometry = source(4, 35 * 16).geometry;
    group.add(...meshes.slice(5, 89).reverse());
    verify();
    group.remove(...meshes.slice(4, 44));
    verify();
    group.remove(...meshes);
    verify();
  } finally { arena.dispose(); }
});

test('retiring an invisible source releases its grouping references even when the visible draw is unchanged', () => {
  const group = new THREE.BundleGroup(), a = source(8, 0), b = source(8, 16);
  b.visible = false;
  group.add(a, b);
  const coverage = new THREE.DataTexture(new Uint8Array(1024 * 128 * 2), 1024, 128, THREE.RGFormat);
  const arena = new VoxelFaceArena(group, make);
  try {
    settle(arena);
    assert.ok((arena as any).groupedOrder.includes(b));
    group.remove(b);
    arena.restoreSources();
    arena.sync(Infinity, Infinity, false, true);
    assert.ok(!(arena as any).groupedSources.includes(b));
    assert.ok(!(arena as any).groupedOrder.includes(b));
    arena.setView(new THREE.Vector3(50, 0, 0), new THREE.Frustum(), coverage, true);
    arena.sync(Infinity, Infinity, true, true, undefined, true);
    assert.equal(arena.stats.sourceDraws, 1);
  } finally { arena.dispose(); coverage.dispose(); }
});

test('removing the last source releases the tile allocation hint before the next publication', () => {
  const group = new THREE.BundleGroup(), mesh = source(65, 0);
  mesh.userData.voxelTile = 11;
  group.add(mesh);
  const arena = new VoxelFaceArena(group, make);
  try {
    settle(arena);
    assert.equal((arena as any).tilePages[11], arena.pages[0]);
    group.remove(mesh);
    settle(arena);
    assert.equal(arena.pages.length, 0);
    assert.equal((arena as any).tilePages[11], undefined);
    assert.equal((arena as any).drawing.length, 0);
    assert.equal((arena as any).drawingMaterials.length, 0);
  } finally { arena.dispose(); }
});

test('visibility guards reuse maps during motion and restore faces on reversal and coverage fades', () => {
  const group = new THREE.BundleGroup(), mesh = source(32, 0);
  mesh.geometry.userData.voxelVisibility = new Float32Array([0, 0, 0, 1, 1, 0, 0, 0, 5, 6, 5, 6, 0, 0, 0, 1, 1, 0, 0, 0, 5, 6, 5, 6]);
  mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); mesh.material = mesh.userData.maskedMaterial;
  mesh.userData.terrainCoverage = new THREE.Vector2(0, 1); group.add(mesh);
  const data = new Uint8Array(1024 * 128 * 2), coverage = new THREE.DataTexture(data, 1024, 128, THREE.RGFormat);
  const arena = new VoxelFaceArena(group, make), camera = new THREE.Vector3(-1000, 0, 0), frustum = new THREE.Frustum();
  const tick = () => { arena.setView(camera, frustum, coverage, true); arena.restoreSources(); arena.sync(Infinity); };
  try {
    tick(); assert.equal(arena.stats.visibleFaces, 0); assert.equal(arena.stats.backFaces, 32);
    const page = arena.pages[0], version = page.map.version;
    camera.x += 10; tick(); assert.equal(page.map.version, version, 'small motion reuses the conservative map');
    camera.x = 1000; tick(); assert.equal(arena.stats.visibleFaces, 32);
    data[0] = 255; coverage.needsUpdate = true; tick(); assert.equal(arena.stats.coveredFaces, 32);
    data[0] = 128; coverage.needsUpdate = true; tick(); assert.equal(arena.stats.visibleFaces, 32, 'partial coverage retains the masked far draw');
    assert.equal(mesh.geometry.getAttribute('voxelOffset'), undefined, 'coverage changes do not recreate geometry');
  } finally { arena.dispose(); coverage.dispose(); }
});

test('handoff stamps limit block tests to changed tiles and their seams, with global fallback', () => {
  const group = new THREE.BundleGroup(), handoff = new TerrainHandoff();
  const arena = new VoxelFaceArena(group, make), eye = new THREE.Vector3(1000, 0, 0), view = new THREE.Frustum();
  for (const tile of [0, 1, 8]) {
    const mesh = source(16, 0), x = tile * 128;
    mesh.userData.voxelTile = tile << 4;
    mesh.userData.maskedMaterial = mesh.material = new THREE.MeshStandardNodeMaterial();
    mesh.geometry.userData.voxelVisibility = new Float32Array([0, 0, 0, 1, 1, 0, 0, 0, x + 34, x + 35, 34, 35]);
    group.add(mesh);
  }
  const tick = (texture = handoff.texture) => {
    const before = arena.stats.coverageBlockTests;
    arena.setView(eye, view, texture, true);
    arena.restoreSources(); arena.sync(Infinity);
    return arena.stats.coverageBlockTests - before;
  };
  const next = new TerrainHandoff();
  try {
    assert.equal(tick(), 3);
    handoff.setReady(2, 2, true, false);
    assert.equal(tick(), 1); assert.equal(arena.stats.coveredFaces, 16);
    handoff.setReady(7, 2, true, false);
    assert.equal(tick(), 2, 'both sides of a tile edge');
    handoff.setReady(23, 2, true, false);
    assert.equal(tick(), 0, 'unrelated tile');
    handoff.setReady(2, 2, false, false);
    assert.equal(tick(), 1); assert.equal(arena.stats.coveredFaces, 0);
    handoff.data[(2 * 1024 + 2) * 2] = 255;
    handoff.texture.userData.voxelVisibilityVersion++;
    assert.equal(tick(), 3, 'unstamped update'); assert.equal(arena.stats.coveredFaces, 16);
    assert.equal(tick(next.texture), 3, 'replacement texture'); assert.equal(arena.stats.coveredFaces, 0);
  } finally { arena.dispose(); handoff.texture.dispose(); next.texture.dispose(); }
});

function cullingFixture(cached: boolean, clustered = false) {
  const group = new THREE.BundleGroup(), mesh = source(16 * 96, 0), bounds = new Float32Array(96 * 12);
  for (let i = 0; i < 96; i++) {
    const angle = i * Math.PI * 2 / 96;
    bounds.set([Math.sin(angle) * (clustered ? 50 : 1000) + (clustered ? 800 : 0),
      (i % 7 - 3) * 80, Math.cos(angle) * (clustered ? 50 : 1000) - (clustered ? 800 : 0),
      20, Math.sin(angle), 0, Math.cos(angle), i % 3 ? 2 : .01, 5, 6, 5, 6], i * 12);
  }
  mesh.geometry.userData.voxelVisibility = bounds;
  mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); mesh.material = mesh.userData.maskedMaterial;
  group.add(mesh);
  const arena = new VoxelFaceArena(group, make); arena.setViewOptimizationsEnabled(cached);
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, .1, 10000), frustum = new THREE.Frustum();
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  const data = new Uint8Array(1024 * 128 * 2), coverage = new THREE.DataTexture(data, 1024, 128, THREE.RGFormat);
  const tick = (mask = coverage, cameraOnly = false) => {
    camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), THREE.WebGPUCoordinateSystem);
    arena.setView(camera.position, frustum, mask, true);
    if (!cameraOnly) arena.restoreSources();
    arena.sync(Infinity, undefined, cameraOnly, cameraOnly, undefined, cameraOnly);
  };
  return { arena, mesh, bounds, camera, frustum, data, coverage, tick };
}

test('local blocks stay visible through moving blend bounds, guard reuse and preview changes', () => {
  for (const backend of ['linear', 'cache', 'tree']) {
    const f = cullingFixture(backend !== 'linear'), origin = bendTorusPoint(16376, 153, 2030);
    const point = new THREE.Vector3(), bent = new THREE.Vector3(), camera = new THREE.Vector3();
    f.arena.setHierarchicalVisibilityEnabled(backend === 'tree');
    f.arena.setTightIdleCullingEnabled(true);
    f.arena.setViewReuse(56, .22, .68);
    f.mesh.material = f.mesh.userData.opaqueMaterial;
    for (let i = 0; i < 96; i++) {
      const a = i * .83, d = 50 + i % 8 * 26;
      f.bounds.set([origin.x + Math.cos(a)*d, origin.y + Math.sin(i)*38, origin.z + Math.sin(a)*d,
        4, 1, 0, 0, 2], 12*i);
    }
    try {
      let checked = 0;
      for (let frame = 0; frame < 120; frame++) {
        const move = Math.max(frame - 36, 0);
        camera.set((16376 + move * .35) % 16384, 153 + Math.sin(move * .06) * 42, (2030 + move) % 2048);
        setTorusViewCorrection(camera);
        bendTorusPoint(camera.x, camera.y, camera.z, f.camera.position);
        f.camera.rotation.y = Math.max(frame - 9, 0) * .024;
        f.tick();
        const map = f.arena.pages[0].map.array;
        const visible = new Set(Array.from({ length: f.arena.stats.paddedFaces / 16 }, (_, i) => map[i * 8] / 16));
        if (frame === 9) {
          assert.ok(visible.size < 96, 'nearby offscreen blocks are removed');
          setTorusViewCorrection(null);
          f.tick();
          assert.equal(f.arena.stats.visibleFaces, 96 * 16, 'an unrelated camera cannot inherit local rejections');
          continue;
        }
        for (let i = 0; i < 96; i++) for (const dx of [-4, 0, 4]) {
          point.fromArray(f.bounds, 12*i); point.x += dx;
          if (f.frustum.containsPoint(projectBentPointForView(point, bent))) {
            assert.ok(visible.has(i), `${backend} lost block ${i} on frame ${frame}`);
            checked++;
          }
        }
      }
      assert.ok(checked > 1000);
    } finally { f.arena.dispose(); f.coverage.dispose(); setTorusViewCorrection(null); }
  }
});

test('camera-only reuse produces the same visible blocks after a membership change', () => {
  const a = cullingFixture(true, true), b = cullingFixture(true, true);
  try {
    let visible = a.mesh.visible, writes = 0;
    Object.defineProperty(a.mesh, 'visible', {
      get: () => visible, set: value => { visible = value; writes++; },
    });
    for (let frame = 0; frame < 12; frame++) {
      writes = 0;
      for (const f of [a, b]) {
        if (frame === 4) f.mesh.parent!.add(source(33, 300));
        f.camera.rotation.y = frame * .42;
        f.tick(f.coverage, f === a && frame > 0);
      }
      if (frame !== 0 && frame !== 4) assert.equal(writes, 0, 'a pure turn leaves merged sources hidden');
      assert.equal(visible, false);
      assert.equal(a.arena.stats.visibleFaces, b.arena.stats.visibleFaces);
      assert.equal(a.arena.stats.draws, b.arena.stats.draws);
      assert.deepEqual(a.arena.pages.map(p => p.map.array), b.arena.pages.map(p => p.map.array));
    }
  } finally {
    for (const f of [a, b]) { f.arena.dispose(); f.coverage.dispose(); }
  }
});

test('cached rotation tests preserve exact maps through position, coverage, material and texture changes', () => {
  const a = cullingFixture(true, true), b = cullingFixture(false, true);
  const textures: THREE.DataTexture[] = [];
  try {
    a.tick(); b.tick();
    for (let frame = 1; frame <= 70; frame++) {
      for (const f of [a, b]) {
        f.camera.rotation.y = frame * .13;
        if (frame === 20) f.camera.position.x = 35;
        if (frame === 30 || frame === 40) { f.data[0] = frame === 30 ? 255 : 128; f.coverage.needsUpdate = true; }
        if (frame === 50) f.mesh.material = f.mesh.userData.opaqueMaterial;
        if (frame === 60) f.mesh.material = f.mesh.userData.maskedMaterial;
        if (frame >= 65) {
          if (textures.length < 2) {
            for (let i = 0; i < 2; i++) { const data = f.data.slice(); data[0] = 255;
              const texture = new THREE.DataTexture(data, 1024, 128, THREE.RGFormat);
              texture.version = f.coverage.version; textures.push(texture); }
          }
          f.tick(textures[f === a ? 0 : 1]);
        } else f.tick();
      }
      for (const key of ['visibleFaces', 'coveredFaces', 'paddedFaces', 'draws'] as const)
        assert.equal(a.arena.stats[key], b.arena.stats[key], `${key} at frame ${frame}`);
      assert.deepEqual(a.arena.pages.map(p => p.map.array), b.arena.pages.map(p => p.map.array));
      if (frame < 20) assert.ok(a.arena.stats.positionBlockTests <= 96, 'rotation evaluates each lazy position cache at most once');
    }
    assert.equal(a.arena.stats.coveredFaces, 16 * 96, 'a new texture with the same version invalidates coverage');
    assert.ok(a.arena.stats.blockCacheBytes > 0);
  } finally {
    for (const f of [a, b]) { f.arena.dispose(); f.coverage.dispose(); assert.equal(f.arena.stats.blockCacheBytes, 0); }
    textures.forEach(t => t.dispose());
  }
});

test('cluster plane masks preserve exact reference maps and reasons across view and coverage changes', () => {
  for (const size of [4, 16, 32, 64]) {
    const candidate = cullingFixture(true), reference = cullingFixture(false);
    (candidate.arena as any).visibilityClusterSize = size;
    try {
      for (let frame = 0; frame < 160; frame++) {
        for (const f of [candidate, reference]) {
          f.camera.position.set(Math.sin(frame * .29) * 1024, (frame % 13) * 30, Math.cos(frame * .23) * 600);
          f.camera.rotation.set(Math.sin(frame * .11), frame * .23, 0);
          f.camera.fov = 30 + frame % 100; f.camera.aspect = .6 + (frame % 5) * .5;
          f.camera.near = frame % 7 ? .1 : 400; f.camera.far = frame % 11 ? 10000 : 700;
          f.data[0] = frame % 3 === 0 ? 255 : frame % 3 === 1 ? 128 : 0; f.coverage.needsUpdate = true;
          f.mesh.material = frame % 5 ? f.mesh.userData.maskedMaterial : f.mesh.userData.opaqueMaterial;
          if (frame === 80) {
            const next = f.bounds.slice(); next[0] += 120; f.mesh.geometry.userData.voxelVisibility = next;
            (f.arena as any).resetView = true;
          }
          f.tick();
        }
        for (const key of ['visibleFaces', 'backFaces', 'outsideFaces', 'coveredFaces', 'paddedFaces', 'draws'] as const)
          assert.equal(candidate.arena.stats[key], reference.arena.stats[key], `${size}/${frame}/${key}`);
        assert.deepEqual(candidate.arena.pages.map(p => p.map.array), reference.arena.pages.map(p => p.map.array));
      }
      (candidate.arena as any).visibilityClusterSize = 0;
      (candidate.arena as any).resetView = true; candidate.tick(); reference.tick();
      assert.deepEqual(candidate.arena.pages.map(p => p.map.array), reference.arena.pages.map(p => p.map.array));
    } finally {
      for (const f of [candidate, reference]) { f.arena.dispose(); f.coverage.dispose(); assert.equal(f.arena.stats.blockCacheBytes, 0); }
    }
  }
});

test('cached rotation guards retain every sphere intersecting the current frustum', () => {
  const f = cullingFixture(true);
  // Wide normal cones disable back-face rejection, isolating frustum guards.
  for (let i = 0; i < 96; i++) f.bounds[i * 12 + 7] = 2;
  f.mesh.material = f.mesh.userData.opaqueMaterial;
  let rejected = 0;
  try {
    for (let frame = 0; frame < 180; frame++) {
      f.camera.rotation.y = frame * .017;
      f.camera.position.set(Math.sin(frame * .09) * 30, 0, Math.cos(frame * .09) * 30);
      f.tick();
      const page = f.arena.pages[0], drawn = new Set<number>();
      for (let i = 0; i < f.arena.stats.paddedFaces / 16; i++) drawn.add(f.arena.getCompactMapsEnabled() ? (page.map.array[i * 4] >>> 5) / 16 : page.map.array[i * 8] / 16);
      rejected += 96 - drawn.size;
      for (let block = 0; block < 96; block++) {
        const at = block * 12, sphere = new THREE.Sphere(new THREE.Vector3(f.bounds[at], f.bounds[at + 1], f.bounds[at + 2]), f.bounds[at + 3]);
        if (f.frustum.intersectsSphere(sphere)) assert.ok(drawn.has(block), `visible block ${block} at frame ${frame}`);
      }
    }
    assert.ok(rejected > 1000, 'the guard test exercises actual rejection');
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});

test('wide reuse retains currently visible blocks through guard crossings, FOV, clipping and teleports', () => {
  const f = cullingFixture(true); f.mesh.material = f.mesh.userData.opaqueMaterial;
  let rejected = 0, checked = 0;
  try {
    for (let frame = 0; frame < 360; frame++) {
      const edge = [0, 15.9, 31.999, 32, 32.001, 63.999, 64.001, -32.001][frame % 8];
      f.camera.position.set(edge, Math.sin(frame * .41) * 42, frame % 19 === 0 ? 600 : Math.cos(frame * .17) * 31.9);
      f.camera.rotation.set(Math.sin(frame * .37) * .3, frame * .0599, 0);
      f.camera.fov = [35, 75, 120][Math.floor(frame / 17) % 3];
      f.camera.aspect = [.7, 16 / 9, 2.8][Math.floor(frame / 23) % 3];
      f.camera.near = frame % 29 === 0 ? 80 : .1;
      f.camera.far = frame % 31 === 0 ? 650 : 10000;
      f.tick();
      const page = f.arena.pages[0], drawn = new Set<number>();
      for (let i = 0; i < f.arena.stats.paddedFaces / 16; i++) drawn.add(page.map.array[i * 8] / 16);
      rejected += 96 - drawn.size;
      for (let block = 0; block < 96; block++) {
        const at = block * 12, sphere = new THREE.Sphere(new THREE.Vector3(f.bounds[at], f.bounds[at + 1], f.bounds[at + 2]), f.bounds[at + 3]);
        const near = sphere.center.distanceTo(f.camera.position) - sphere.radius <= 256;
        const facing = !voxelBlockBackFacing(f.bounds, at, f.camera.position.x, f.camera.position.y, f.camera.position.z);
        if (near || (facing && f.frustum.intersectsSphere(sphere))) {
          checked++; assert.ok(drawn.has(block), `required block ${block} at frame ${frame}`);
        }
      }
    }
    assert.ok(checked > 1000); assert.ok(rejected > 1000);
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});

test('translation reuse crosses the old guard and refreshes at the new guard', () => {
  const f = cullingFixture(true);
  try {
    f.tick(); const count = f.arena.stats.positionBlockTests;
    for (const x of [16, 24, 31.999]) { f.camera.position.x = x; f.tick(); assert.equal(f.arena.stats.positionBlockTests, count); }
    f.camera.position.x = 32; f.tick(); assert.ok(f.arena.stats.positionBlockTests > count);
    const after = f.arena.stats.positionBlockTests;
    f.camera.position.x = -32; f.tick(); assert.ok(f.arena.stats.positionBlockTests > after, 'rapid reversal refreshes');
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});

for (const cached of [true, false]) test(`empty-frustum recovery bypasses reuse slack (cached=${cached})`, () => {
  const f = cullingFixture(cached); f.mesh.material = f.mesh.userData.opaqueMaterial;
  const tick = () => { f.arena.setView(f.camera.position, f.frustum, f.coverage, true); f.arena.restoreSources(); f.arena.sync(Infinity); };
  try {
    for (const p of f.frustum.planes) p.setComponents(0, 0, 0, .2);
    tick(); const visible = f.arena.stats.visibleFaces; assert.ok(visible > 0);
    f.frustum.planes[0].constant = -.2; tick(); assert.equal(f.arena.stats.visibleFaces, 0);
    f.frustum.planes[0].constant = .2; tick(); assert.equal(f.arena.stats.visibleFaces, visible);
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});

test('geometry publication and projection changes replace stale visibility under a stationary camera', () => {
  const f = cullingFixture(true); f.mesh.material = f.mesh.userData.opaqueMaterial;
  try {
    f.tick(); setWorldProjection('flat'); f.tick(); assert.equal(f.arena.stats.visibleFaces, 16 * 96);
    setWorldProjection('torus'); f.tick(); assert.ok(f.arena.stats.visibleFaces < 16 * 96);
    f.mesh.geometry.dispose(); f.mesh.geometry = source(16, 0).geometry;
    f.mesh.geometry.userData.voxelVisibility = new Float32Array([0, 0, -1000, 10, 0, 0, 1, 2, 5, 6, 5, 6]);
    f.tick(); assert.equal(f.arena.stats.residentFaces, 16); assert.equal(f.arena.stats.visibleFaces, 16);
    f.mesh.geometry.dispose(); f.mesh.geometry = source(16, 0).geometry;
    f.mesh.geometry.userData.voxelVisibility = new Float32Array([0, 0, 1000, 10, 0, 0, 1, 2, 5, 6, 5, 6]);
    f.tick(); assert.equal(f.arena.stats.residentFaces, 16); assert.equal(f.arena.stats.visibleFaces, 0);
  } finally { setWorldProjection('torus'); f.arena.dispose(); f.coverage.dispose(); }
});

// Decode the actual draw arguments and index buffers into the ordered GPU face
// records/corners. This checks topology across partial blocks and run barriers.
function submittedVertices(arena: VoxelFaceArena) {
  const output: unknown[] = [];
  const draws = arena.pages.flatMap(page => page.runs.filter(mesh => mesh.visible).map(mesh => ({ page, mesh })))
    .sort((a, b) => a.mesh.renderOrder - b.mesh.renderOrder);
  for (const { page, mesh } of draws) {
    const geometry = mesh.geometry, indices = geometry.index!.array;
    const instances = geometry.isInstancedBufferGeometry ? geometry.instanceCount : 1;
    for (let instance = 0; instance < instances; instance++) for (let i = 0; i < geometry.drawRange.count; i++) {
      const vertex = indices[geometry.drawRange.start + i], face = Math.floor(vertex / 4) + instance * (indices.length / 6);
      if (face >= mesh.userData.voxelArenaFaces) continue;
      const compact = arena.getCompactMapsEnabled(), stride = compact ? 4 : 8;
      const at = (Math.floor(face / 16) + mesh.userData.voxelArenaBase) * stride, local = face % 16;
      const start = compact ? page.map.array[at] >>> 5 : page.map.array[at];
      const count = compact ? page.map.array[at] & 31 : page.map.array[at + 1];
      const valid = local < count, record = (start + Math.min(local, count - 1)) * 4;
      const origin = compact ? page.map.array.slice(at + 1, at + 4) : page.map.array.slice(at + 2, at + 5);
      if (!valid) continue;
      output.push([mesh.renderOrder, mesh.material === page.mesh.userData.maskedMaterial, valid, vertex % 4,
        ...origin, ...page.data.array.slice(record, record + 4)]);
    }
  }
  return output;
}

test('block instances preserve triangle order, partial blocks and material/unmerged barriers', () => {
  const group = new THREE.BundleGroup(), a = source(17, 0), barrier = source(7, 512), b = source(33, 1024), c = source(5, 1536);
  barrier.userData.voxelArenaCompatible = false;
  b.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); b.material = b.userData.maskedMaterial;
  group.add(a, barrier, b, c);
  const arena = new VoxelFaceArena(group, () => {
    const mesh = make(); mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); return mesh;
  });
  try {
    arena.setBlockInstancingEnabled(true);
    settle(arena); const expected = submittedVertices(arena), page = arena.pages[0];
    assert.ok(expected.length > 0); assert.equal(page.mesh.geometry.index!.array.byteLength, 768);
    assert.equal(arena.stats.draws, 3); const bytes = arena.stats.bytes, dataVersion = page.data.version;
    for (const blocks of [false, true, false, true]) {
      arena.restoreSources(); arena.setBlockInstancingEnabled(blocks); arena.sync(Infinity);
      assert.deepEqual(submittedVertices(arena), expected);
      assert.equal(page.data.version, dataVersion, 'changing draw layout does not republish faces');
      assert.equal(arena.stats.residentFaces, 55); assert.equal(arena.stats.visibleFaces, 55);
      assert.equal(arena.stats.bytes, blocks ? bytes : bytes - 768 + 256 * 1024 * 6 * 4);
      assert.equal(a.geometry.getAttribute('voxelOffset'), undefined);
    }
    arena.restoreSources(); group.remove(b); arena.sync(Infinity);
    const changed = submittedVertices(arena);
    arena.restoreSources(); arena.setBlockInstancingEnabled(false); arena.sync(Infinity);
    assert.deepEqual(submittedVertices(arena), changed, 'removal updates both layouts identically');
  } finally { arena.dispose(); }
});

test('drawing reference switches retain storage and release replaced materials exactly once', () => {
  const group = new THREE.BundleGroup(), mesh = source(33, 0); group.add(mesh);
  const retired = new Map<THREE.Material, number>();
  const arena = new VoxelFaceArena(group, () => {
    const page = make(); page.userData.opaqueMaterial = page.material;
    page.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial();
    for (const material of [page.material, page.userData.maskedMaterial]) {
      retired.set(material, 0); material.addEventListener('dispose', () => retired.set(material, retired.get(material)! + 1));
    }
    return page;
  });
  try {
    arena.setBlockInstancingEnabled(true);
    settle(arena); const page = arena.pages[0], data = page.data, map = page.map, index = page.mesh.geometry.index;
    arena.restoreSources(); arena.setBlockInstancingEnabled(false); arena.sync(Infinity);
    assert.equal(page.data, data); assert.equal(page.map, map); assert.notEqual(page.mesh.geometry.index, index);
    assert.deepEqual([...retired.values()], [1, 1, 0, 0]);
    arena.setBlockInstancingEnabled(false); assert.equal(retired.size, 4, 'idempotent switches do not create materials');
    let disposals = 0; page.mesh.geometry.addEventListener('dispose', () => disposals++);
    arena.setBlockInstancingEnabled(true); assert.equal(disposals, 1);
    arena.setBlockInstancingEnabled(true); assert.equal(disposals, 1);
    arena.dispose(); assert.deepEqual([...retired.values()], [1, 1, 1, 1, 1, 1]);
  } finally { arena.dispose(); }
});

test('packed varying reference restores material identity and retires both variants on layout changes', () => {
  const group = new THREE.BundleGroup(); group.add(source(33, 0));
  const retired = new Map<THREE.Material, number>();
  const arena = new VoxelFaceArena(group, () => {
    const mesh = make(); mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial();
    for (const material of [mesh.material, mesh.userData.maskedMaterial]) {
      retired.set(material, 0); material.addEventListener('dispose', () => retired.set(material, retired.get(material)! + 1));
    }
    return mesh;
  });
  try {
    settle(arena); const page = arena.pages[0], packed = page.mesh.material, data = page.data, map = page.map;
    const faces = submittedVertices(arena);
    arena.setPackedVaryingsEnabled(false); const reference = page.mesh.material;
    for (let i = 0; i < 6; i++) {
      arena.setPackedVaryingsEnabled(true); assert.equal(page.mesh.material, packed);
      arena.setPackedVaryingsEnabled(false); assert.equal(page.mesh.material, reference);
    }
    assert.equal(retired.size, 4); assert.deepEqual([...retired.values()], [0, 0, 0, 0]);
    assert.equal(page.data, data); assert.equal(page.map, map); assert.deepEqual(submittedVertices(arena), faces);
    arena.setCompactMapsEnabled(true);
    assert.deepEqual([...retired.values()], [1, 1, 1, 1, 0, 0]);
    arena.setPackedVaryingsEnabled(true);
    arena.dispose(); assert.ok([...retired.values()].every(n => n === 1));
  } finally { arena.dispose(); }
});


test('compact maps preserve ordered faces, origins and tails through switches and publication', () => {
  const group = new THREE.BundleGroup(), a = source(17, -16384), b = source(33, 512), barrier = source(7, 0);
  barrier.userData.voxelArenaCompatible = false;
  b.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); b.material = b.userData.maskedMaterial;
  a.userData.voxelOrigin.y = 17.25; b.userData.voxelOrigin.z = 16384;
  group.add(a, barrier, b); const arena = new VoxelFaceArena(group, make);
  try {
    assert.equal(arena.getCompactMapsEnabled(), false, 'experimental maps must not become the default without full-frame evidence');
    arena.setCompactMapsEnabled(true);
    settle(arena); const expected = submittedVertices(arena), page = arena.pages[0], data = page.data;
    const compactBytes = arena.stats.bytes, compactUpload = arena.stats.mapUploadBytes;
    assert.equal(page.map.count, 256 * 1024 / 16);
    for (const enabled of [false, true, false, true]) {
      arena.restoreSources(); arena.setCompactMapsEnabled(enabled); arena.sync(Infinity);
      assert.deepEqual(submittedVertices(arena), expected);
      assert.equal(page.data, data); assert.equal(arena.stats.residentFaces, 50);
      assert.equal(arena.stats.bytes, compactBytes + (enabled ? 0 : 256 * 1024));
      assert.equal(arena.stats.mapUploadBytes, compactUpload * (enabled ? 1 : 2));
    }
    arena.restoreSources(); group.remove(a); const c = source(19, 1024); group.add(c); settle(arena);
    const changed = submittedVertices(arena);
    arena.restoreSources(); arena.setCompactMapsEnabled(false); arena.sync(Infinity);
    assert.deepEqual(submittedVertices(arena), changed, 'reused ranges and new partial blocks decode identically');
  } finally { arena.dispose(); }
});

test('compact map addresses remain lossless at the last page block for every tail count', () => {
  const group = new THREE.BundleGroup(), a = source(256 * 1024 - 16, 0); group.add(a);
  const arena = new VoxelFaceArena(group, make);
  try {
    arena.setCompactMapsEnabled(true); settle(arena);
    for (let count = 1; count <= 16; count++) {
      arena.restoreSources(); const tail = source(count, -512); group.add(tail); settle(arena);
      const page = arena.pages[0], at = (page.map.count - 1) * 4, address = page.map.array[at];
      assert.equal(arena.pages.length, 1); assert.equal(address >>> 5, 256 * 1024 - 16);
      assert.equal(address & 31, count); assert.ok(address < 2 ** 23);
      arena.restoreSources(); group.remove(tail); arena.sync(Infinity);
    }
  } finally { arena.dispose(); }
});

test('map switches retire GPU storage once per renderer without retaining previous layouts', () => {
  const group = new THREE.BundleGroup(); group.add(source(17, 0));
  const arena = new VoxelFaceArena(group, make), deleted: unknown[][] = [[], []];
  arena.setCompactMapsEnabled(true); settle(arena); const page = arena.pages[0], old = page.map;
  for (const row of deleted) {
    const renderer = { _attributes: { delete: (a: unknown) => row.push(a) } };
    for (let i = 0; i < 2; i++) page.mesh.onBeforeRender(renderer as any,
      null as any, null as any, page.mesh.geometry, page.mesh.material, null as any);
  }
  arena.setCompactMapsEnabled(false); const reference = page.map;
  arena.setCompactMapsEnabled(false); assert.equal(page.map, reference);
  arena.setCompactMapsEnabled(true); const compact = page.map;
  arena.dispose(); arena.dispose();
  for (const row of deleted) assert.deepEqual(row, [old, reference, page.data, compact]);
});

for (const cached of [false, true]) test(`flat blocks outside the camera can cull inside the torus flattening radius (cached=${cached})`, () => {
  const group = new THREE.BundleGroup(), mesh = source(32, 0), data = new Float32Array(24);
  data.set([0, 0, -100, 2, 0, 0, 0, 2, 0, 1, 0, 1], 0);
  data.set([0, 0, 100, 2, 0, 0, 0, 2, 0, 1, 0, 1], 12);
  mesh.geometry.userData.voxelVisibility = data; mesh.geometry.userData.voxelProjection = 'flat'; group.add(mesh);
  const arena = new VoxelFaceArena(group, make), camera = new THREE.PerspectiveCamera(70, 16/9, .1, 1024);
  const frustum = new THREE.Frustum().setFromProjectionMatrix(camera.projectionMatrix);
  const coverage = new THREE.DataTexture(new Uint8Array(1024*128*2),1024,128,THREE.RGFormat);
  arena.setViewOptimizationsEnabled(cached);
  const tick = () => {arena.setView(camera.position, frustum, coverage, true);arena.restoreSources();arena.sync(Infinity);};
  try {
    setWorldProjection('flat');arena.setFlatBlockCullingEnabled(false);tick();assert.equal(arena.stats.visibleFaces,32);
    const original = Array.from(arena.pages[0].map.array);
    arena.setFlatBlockCullingEnabled(true);tick();assert.equal(arena.stats.visibleFaces,16);assert.equal(arena.stats.outsideFaces,16);
    assert.equal(arena.pages[0].map.array[0],0,'the visible front block remains');
    arena.setFlatBlockCullingEnabled(false);tick();assert.deepEqual(Array.from(arena.pages[0].map.array),original);
    arena.setFlatBlockCullingEnabled(true);setWorldProjection('torus');mesh.geometry.userData.voxelProjection='torus';tick();
    assert.equal(arena.stats.visibleFaces,32,'torus keeps the flattening exemption');
  } finally {arena.dispose();coverage.dispose();setWorldProjection('torus');}
});

for (const cached of [false, true]) test(`turns tighten translation only until the eye moves (cached=${cached})`, () => {
  const actual = cullingFixture(cached), turn = cullingFixture(cached), moving = cullingFixture(cached);
  const views = [actual, turn, moving];
  const selection = (v: typeof actual) => {
    const map = v.arena.pages[0].map.array;
    return Array.from({ length: v.arena.stats.paddedFaces / 16 }, (_, i) => map[i * 8] / 16);
  };
  try {
    for (const v of views) {
      v.mesh.material = v.mesh.userData.opaqueMaterial;
      for (let i = 0; i < 96; i++) v.bounds[i * 12 + 7] = 2;
      v.arena.setViewReuse(v === turn ? 6 : 56, .22, .68);
    }
    actual.arena.setTightIdleCullingEnabled(true);
    for (let i = 0; i < 10; i++) actual.tick();
    assert.equal(actual.arena.stats.tightIdle, true);
    for (const v of views) {
      v.camera.rotation.y = .4;
      v.tick();
    }
    assert.deepEqual(selection(actual), selection(turn));
    assert.ok(selection(turn).length < selection(moving).length);
    for (let i = 1; i <= 90; i++) {
      actual.camera.rotation.y = turn.camera.rotation.y = .4 + i * .021;
      actual.tick(); turn.tick();
      assert.deepEqual(selection(actual), selection(turn));
    }
    for (const v of [actual, moving]) {
      v.camera.rotation.copy(actual.camera.rotation);
      v.camera.position.x += .001;
      v.tick();
    }
    assert.deepEqual(selection(actual), selection(moving), 'restore full padding before rendering a translated frame');
  } finally {
    for (const v of views) { v.arena.dispose(); v.coverage.dispose(); }
  }
});

for (const cached of [false, true]) test(`idle tightening preserves visible blocks and restores motion guards (cached=${cached})`, () => {
  const f = cullingFixture(cached); f.mesh.material = f.mesh.userData.opaqueMaterial;
  for (let i = 0; i < 96; i++) f.bounds[i * 12 + 7] = 2;
  f.arena.setTightIdleCullingEnabled(true);
  try {
    f.tick(); const wide = f.arena.stats.visibleFaces;
    for (let i = 0; i < 8; i++) f.tick();
    assert.ok(f.arena.stats.visibleFaces < wide, 'stationary view submits fewer outside blocks');
    const resident = f.arena.stats.residentFaces;
    for (let frame = 0; frame < 160; frame++) {
      // Include sub-threshold motion, large turns, and stops after each move.
      if (frame % 10 === 0) {
        f.camera.rotation.y += frame % 20 === 0 ? .000001 : .3;
        f.camera.position.x += .00001;
        f.camera.fov = frame % 30 === 0 ? 110 : 75;
      }
      f.tick();
      const page = f.arena.pages[0], drawn = new Set<number>();
      for (let i = 0; i < f.arena.stats.paddedFaces / 16; i++) drawn.add(page.map.array[i * 8] / 16);
      for (let block = 0; block < 96; block++) {
        const at = block * 12, sphere = new THREE.Sphere(new THREE.Vector3(f.bounds[at], f.bounds[at + 1], f.bounds[at + 2]), f.bounds[at + 3]);
        if (f.frustum.intersectsSphere(sphere)) assert.ok(drawn.has(block), `visible block ${block} at frame ${frame}`);
      }
      assert.equal(f.arena.stats.residentFaces, resident);
    }
    f.arena.setTightIdleCullingEnabled(false); f.tick();
    const disabled = f.arena.stats.visibleFaces;
    for (let i = 0; i < 10; i++) f.tick();
    assert.equal(f.arena.stats.visibleFaces, disabled, 'reference stays wide after stopping');
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});

test('incremental map uploads match full uploads through coverage, compaction and storage changes', () => {
  setWorldProjection('flat');
  const fixtures = [true, false].map(incremental => {
    const group = new THREE.BundleGroup(), meshes = [source(64, 0), source(64, 128)];
    for (const [i, mesh] of meshes.entries()) {
      mesh.userData.maskedMaterial = mesh.material;
      mesh.geometry.userData.voxelProjection = 'flat';
      const bounds = new Float32Array(4 * 12);
      for (let b = 0; b < 4; b++) bounds.set([0, 0, -500, 1, 0, 0, 0, 2,
        i * 128 + b * 16 + 2, i * 128 + b * 16 + 14, 2, 14], b * 12);
      mesh.geometry.userData.voxelVisibility = bounds; group.add(mesh);
    }
    const arena = new VoxelFaceArena(group, make); arena.incrementalMapUploads = incremental;
    const coverage = new THREE.DataTexture(new Uint8Array(1024 * 128 * 2), 1024, 128, THREE.RGFormat);
    const camera = new THREE.Vector3(), frustum = new THREE.Frustum();
    frustum.planes.forEach(p => p.setComponents(0, 0, 0, 1));
    const tick = () => { arena.setView(camera, frustum, coverage, true); arena.restoreSources(); arena.sync(Infinity); };
    tick(); return { arena, coverage, camera, meshes, tick };
  });
  const compare = () => {
    const [a, b] = fixtures.map(f => f.arena);
    assert.equal(a.stats.visibleFaces, b.stats.visibleFaces);
    assert.equal(a.stats.draws, b.stats.draws);
    for (let p = 0; p < a.pages.length; p++) {
      const length = a.pages[p].runs.reduce((sum, m) => sum + (m.visible ? m.userData.voxelArenaFaces / 16 : 0), 0)
        * ((a as any).compactMaps ? 4 : 8);
      assert.deepEqual(a.pages[p].map.array.slice(0, length), b.pages[p].map.array.slice(0, length));
    }
  };
  const setCoverage = (cx: number, value: number) => { for (const f of fixtures) {
    f.coverage.image.data![cx * 2] = value; f.coverage.needsUpdate = true; f.tick();
  } compare(); };
  try {
    compare();
    for (const f of fixtures) f.arena.pages[0].map.clearUpdateRanges();
    setCoverage(700, 255);
    assert.equal(fixtures[0].arena.stats.mapUploadBytes, 0, 'an unrelated coverage epoch does not upload unchanged maps');
    assert.ok(fixtures[1].arena.stats.mapUploadBytes > 0);
    setCoverage(10, 255);
    assert.equal(fixtures[0].arena.stats.mapUploadBytes, 3 * 8 * 4, 'only the changed second entry uploads');
    assert.equal(fixtures[0].arena.pages[0].map.updateRanges[0].start, 4 * 8);
    setCoverage(1, 255);
    assert.ok(fixtures[0].arena.pages[0].map.updateRanges.some(r => r.start === 4 * 8), 'unconsumed prior upload ranges remain queued');
    for (const visible of [false, true, false, true]) {
      for (const f of fixtures) { f.arena.restoreSources(); f.meshes[0].visible = visible; f.arena.sync(Infinity); }
      compare();
    }
    for (const compact of [true, false]) {
      for (const f of fixtures) { f.arena.setCompactMapsEnabled(compact); f.tick(); }
      compare(); assert.ok(fixtures[0].arena.stats.mapUploadBytes > 0, 'new storage is initialized even if list identities match');
    }
    setCoverage(1, 0); setCoverage(10, 0);
    for (const f of fixtures) { f.camera.x += 64; f.tick(); }
    compare(); assert.equal(fixtures[0].arena.stats.mapUploadBytes, 0, 'camera epochs with identical block lists reuse storage');
  } finally {
    for (const f of fixtures) { f.arena.dispose(); f.coverage.dispose(); }
    setWorldProjection('torus');
  }
});


test('hierarchy switches restore exact ordered maps and release auxiliary metadata', () => {
  const f = cullingFixture(true);
  try {
    f.tick();
    const maps = f.arena.pages.map(p => p.map.array.slice()), bytes = f.arena.stats.blockCacheBytes;
    for (const enabled of [false, true, false, true]) {
      f.arena.setHierarchicalVisibilityEnabled(enabled); f.tick();
      assert.deepEqual(f.arena.pages.map(p => p.map.array), maps);
      if (enabled) assert.equal(f.arena.stats.blockCacheBytes, bytes);
      else assert.ok(f.arena.stats.blockCacheBytes < bytes);
    }
  } finally { f.arena.dispose(); f.coverage.dispose(); assert.equal(f.arena.stats.blockCacheBytes, 0); }
});

test('hierarchical lists count partial tail blocks exactly through coverage and camera changes', () => {
  const candidate = cullingFixture(true), reference = cullingFixture(false);
  try {
    for (const f of [candidate, reference]) f.mesh.geometry.instanceCount -= 9;
    for (let frame = 0; frame < 36; frame++) {
      for (const f of [candidate, reference]) {
        f.camera.rotation.y = frame * .24;
        f.camera.position.set(Math.sin(frame) * 100, 0, Math.cos(frame) * 100);
        f.data[0] = frame % 3 === 0 ? 255 : frame % 3 === 1 ? 128 : 0;
        f.coverage.needsUpdate = true; f.tick();
      }
      for (const key of ['visibleFaces', 'paddedFaces', 'coveredFaces', 'draws'] as const)
        assert.equal(candidate.arena.stats[key], reference.arena.stats[key], `${frame}/${key}`);
      const stats = candidate.arena.stats;
      assert.equal(stats.visibleFaces + stats.backFaces + stats.outsideFaces + stats.coveredFaces, 96 * 16 - 9);
      assert.deepEqual(candidate.arena.pages.map(p => p.map.array), reference.arena.pages.map(p => p.map.array));
    }
  } finally { for (const f of [candidate, reference]) { f.arena.dispose(); f.coverage.dispose(); } }
});

/** Many small tiles on a ring around the origin, each a separate arena entry. */
function ringFixture(tiles: number, blocksPerTile = 4) {
  const group = new THREE.BundleGroup(), meshes: VoxelFaceMesh[] = [], required: { mesh: VoxelFaceMesh; bounds: Float32Array }[] = [];
  for (let t = 0; t < tiles; t++) {
    const mesh = source(16 * blocksPerTile, t * 128), bounds = new Float32Array(blocksPerTile * 12);
    for (let b = 0; b < blocksPerTile; b++) {
      const angle = (t + b / blocksPerTile) * Math.PI * 2 / tiles;
      bounds.set([Math.sin(angle) * 900, (b - 1.5) * 40, Math.cos(angle) * 900, 20,
        Math.sin(angle), 0, Math.cos(angle), b % 2 ? 2 : .01, 5, 6, 5, 6], b * 12);
    }
    mesh.geometry.userData.voxelVisibility = bounds; mesh.userData.voxelTile = t;
    // Alternate materials so the page holds several runs with their own map bases.
    if (t % 3 === 1) { mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); mesh.material = mesh.userData.maskedMaterial; }
    group.add(mesh); meshes.push(mesh); required.push({ mesh, bounds });
  }
  const paged = () => {
    const mesh = make(); mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); return mesh;
  };
  const arena = new VoxelFaceArena(group, paged);
  const camera = new THREE.PerspectiveCamera(75, 16 / 9, .1, 10000), frustum = new THREE.Frustum();
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  const coverage = new THREE.DataTexture(new Uint8Array(1024 * 128 * 2), 1024, 128, THREE.RGFormat);
  const tick = (cameraOnly = false) => {
    camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse), THREE.WebGPUCoordinateSystem);
    const refresh = arena.setView(camera.position, frustum, coverage, true);
    if (!cameraOnly) { arena.restoreSources(); arena.sync(Infinity); }
    else if (refresh) arena.sync(Infinity, Infinity, true, true, undefined, true);
    else arena.idle();
  };
  /** Every block the exact tests require at the current view must be in a drawn run's map. */
  const assertConservative = (label: string) => {
    const entries = (arena as any).entries as Map<VoxelFaceMesh, { start: number; page: { map: THREE.StorageBufferAttribute } }>;
    const drawn = new Set<string>();
    for (const page of arena.pages) for (const run of page.runs) if (run.visible) {
      const base = run.userData.voxelArenaBase, blocks = Math.ceil(run.userData.voxelArenaFaces / 16);
      for (let i = 0; i < blocks; i++) {
        const start = page.map.itemSize === 1 ? page.map.array[base + i] & 0xffff0 : page.map.array[(base + i) * 8];
        drawn.add(`${arena.pages.indexOf(page)}:${start}`);
      }
    }
    let checked = 0;
    for (const { mesh, bounds } of required) {
      const entry = entries.get(mesh)!, page = arena.pages.findIndex(p => p.map === entry.page.map);
      for (let block = 0; block * 12 < bounds.length; block++) {
        const at = block * 12, sphere = new THREE.Sphere(new THREE.Vector3(bounds[at], bounds[at + 1], bounds[at + 2]), bounds[at + 3]);
        const near = sphere.center.distanceTo(camera.position) - sphere.radius <= 256;
        const facing = !voxelBlockBackFacing(bounds, at, camera.position.x, camera.position.y, camera.position.z);
        if (near || (facing && frustum.intersectsSphere(sphere))) {
          checked++; assert.ok(drawn.has(`${page}:${entry.start + block * 16}`), `${label}: required block ${block} of tile ${mesh.userData.voxelTile}`);
        }
      }
    }
    return checked;
  };
  const current = () => {
    const epoch = (arena as any).viewEpoch; let count = 0;
    for (const entry of ((arena as any).entries as Map<unknown, { visibility?: { view: number } }>).values()) if (entry.visibility?.view === epoch) count++;
    return count;
  };
  /** What a recorded command bundle depends on: ordered draws, pipelines, counts. */
  const commands = () => group.children.filter(mesh => mesh.visible).sort((a, b) => a.renderOrder - b.renderOrder)
    .map(mesh => { const m = mesh as VoxelFaceMesh; return `${m.id}/${(m.material as unknown as { id: number }).id}/${m.geometry.instanceCount}/${m.geometry.drawRange.count}`; }).join(' ');
  return { arena, group, meshes, camera, coverage, tick, assertConservative, current, commands,
    dispose() { arena.dispose(); coverage.dispose(); } };
}

test('large turns stage CPU selections without touching the live map, and flush on reversal or teleport', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(56, .22, .68);
    settle(f.arena); f.tick();
    let staged = 0, published = 0;
    for (let i = 1; i < 90; i++) {
      const previous = f.commands(), version = f.group.version;
      f.camera.rotation.y += (i < 36 ? 1 : -1) * .037;
      if (i === 57) f.camera.position.x += 700;
      f.tick(true);
      if (f.current() < 128) {
        staged++;
        assert.equal(f.group.version, version);
        assert.equal(f.commands(), previous);
        assert.equal(f.arena.stats.mapUploadBytes, 0);
      } else if (f.arena.stats.mapUploadBytes) published++;
      if (i === 57) assert.equal(f.current(), 128);
      f.assertConservative(`frame ${i}`);
    }
    assert.ok(staged > 10 && published > 5);
  } finally { f.dispose(); }
});

test('losing near coverage reveals masked blocks immediately during a staged turn', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(56, .22, .68);
    f.coverage.image.data![0] = 255; f.coverage.needsUpdate = true;
    settle(f.arena); f.tick();
    assert.ok(f.arena.stats.coveredFaces > 0);
    for (let i = 0; i < 12 && f.current() === 128; i++) {
      f.camera.rotation.y += .037; f.tick(true);
    }
    assert.ok(f.current() < 128, 'refresh is in progress');
    f.coverage.image.data![0] = 0; f.coverage.needsUpdate = true;
    f.tick();
    assert.equal(f.arena.stats.coveredFaces, 0);
    assert.ok(f.arena.stats.mapUploadBytes > 0);
    f.assertConservative('handoff during refresh');
    f.camera.fov = 125; f.tick(true);
    assert.equal(f.current(), 128);
    f.assertConservative('widened field of view');
  } finally { f.dispose(); }
});

test('predicted planes stay conservative through a reversing turn with a torus camera', () => {
  const f = ringFixture(128, 12);
  const eye = new THREE.Vector3(8192, 100, 1024);
  try {
    setTorusViewCorrection(eye);
    bendTorusPoint(eye.x, eye.y, eye.z, f.camera.position);
    f.camera.lookAt(0, 0, 0);
    f.arena.setViewReuse(56, .22, .68);
    settle(f.arena); f.tick();
    let predicted = 0, rapid = 0, sharedPosition = 0, required = 0;
    for (let i = 0; i < 120; i++) {
      eye.x += .75;
      setTorusViewCorrection(eye);
      bendTorusPoint(eye.x, eye.y, eye.z, f.camera.position);
      f.camera.rotateY(i < 36 ? .037 : i < 72 ? -.037 : i < 96 ? .199 : -.199);
      const state = f.arena as any, epoch = state.viewEpoch, position = state.positionEpoch;
      f.tick(true);
      if (state.viewEpoch !== epoch && state.staleEpoch !== -1 && state.localOffset < Infinity) {
        const actual = new THREE.Frustum().setFromProjectionMatrix(
          new THREE.Matrix4().multiplyMatrices(f.camera.projectionMatrix, f.camera.matrixWorldInverse), THREE.WebGPUCoordinateSystem);
        if (!actual.planes[0].normal.equals(state.frustum.planes[0].normal)) predicted++;
        if (i >= 72) rapid++;
        if (position === state.positionEpoch && !state.camera.equals(f.camera.position)) sharedPosition++;
      }
      required += f.assertConservative('torus turn ' + i);
    }
    assert.ok(predicted > 4 && rapid > 4 && sharedPosition > 2 && required > 0);
  } finally { setTorusViewCorrection(null); f.dispose(); }
});

test('flight with changing pitch spreads visibility work even while translation dominates the guard', () => {
  const f = ringFixture(128, 12);
  try {
    // Put the synthetic block ring around the bent starting eye.
    const center = bendTorusPoint(8200, 130, 1032);
    for (const mesh of f.meshes) {
      const bounds = mesh.geometry.userData.voxelVisibility as Float32Array;
      for (let i = 0; i < bounds.length; i += 12) {
        bounds[i] += center.x;
        bounds[i + 1] += center.y;
        bounds[i + 2] += center.z;
      }
    }
    f.arena.setViewReuse(32, .225, .64);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena);
    const state = f.arena as unknown as { viewEpoch: number; refreshPending: number };
    let staged = 0, checked = 0;
    // Settle, turn in place, then fly 384 m and climb 24 m while looking up
    // and down. Start moving during the last turn migration.
    const frames = 900;
    for (let frame = -48; frame < frames; frame++) {
      const t = Math.max(0, frame) / (frames - 1), moving = Math.max(0, t - .25);
      f.camera.position.set(8200 + moving * 512, 129.62 + Math.min(1, moving * 10) * 24, 1032);
      f.camera.rotation.set(-.42 + .65 * Math.sin(t * Math.PI * 8), Math.PI / 2 + t * Math.PI * 7.5, 0, 'YXZ');
      setTorusViewCorrection(f.camera.position);
      applyCameraBend(f.camera);
      const epoch = state.viewEpoch;
      f.tick(frame !== -48);
      if (frame >= frames / 4 && state.viewEpoch !== epoch) {
        assert.ok(state.refreshPending > 0, 'full refresh during steady flight at frame ' + frame);
        staged++;
      }
      checked += f.assertConservative('curved flight ' + frame);
    }
    assert.ok(staged > 0 && staged < frames / 10);
    assert.ok(checked > 0);
  } finally { setTorusViewCorrection(null); f.dispose(); }
});

test('starting to move during a turn keeps both queries inside the short translation limit', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(32, .225, .64);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    for (let frame = 0; frame < 48; frame++) f.tick(true);
    const state = f.arena as unknown as { viewEpoch: number; refreshPending: number };
    for (let frame = 0; frame < 32 && !state.refreshPending; frame++) {
      f.camera.rotation.y += .022;
      f.tick(true);
    }
    assert.ok(state.refreshPending > 0, 'turn refresh in progress');
    const turn = state.viewEpoch;
    f.camera.position.x = .35;
    f.camera.rotation.y += .022;
    f.tick(true);
    assert.equal(state.viewEpoch, turn, 'the short step can finish the turn across multiple frames');
    assert.ok(state.refreshPending > 0);
    f.assertConservative('first step while turning');
    f.camera.position.x = 6.1;
    f.tick(true);
    assert.equal(state.refreshPending, 0);
    assert.equal(f.current(), 128, 'both short queries expire before drawing outside 6 m');
    f.assertConservative('after leaving both turn guards');
  } finally { f.dispose(); }
});

test('straight travel narrows the next query and keeps the old angle through a reversal', () => {
  const f = ringFixture(160, 12);
  try {
    f.arena.setTightIdleCullingEnabled(true);
    f.arena.setViewReuse(32, .225, .64);
    settle(f.arena); f.tick();
    const state = f.arena as any;
    let narrow = 0, ahead = 0, mixed = 0;
    for (let frame = 0; frame < 80; frame++) {
      f.camera.position.x += frame < 46 ? 1 : -1.5;
      if (frame >= 46 && frame < 55) f.camera.rotateY(.016);
      if (frame === 55) f.camera.rotateY(-.48);
      f.tick(true);
      if (state.viewReuse.normal < .225) {
        narrow++;
        if (state.camera.x > f.camera.position.x) ahead++;
      }
      if (state.staleEpoch >= 0 && state.staleNormal !== state.viewReuse.normal) mixed++;
      f.assertConservative('change of direction ' + frame);
    }
    assert.ok(narrow > 0 && ahead > 0 && mixed > 0);
    f.camera.position.x -= 400;
    f.camera.rotateY(2);
    f.tick(true);
    assert.equal(state.viewReuse.normal, .225);
    assert.equal(f.current(), 160);
    f.assertConservative('teleport after a straight run');
  } finally { f.dispose(); }
});

test('large scenes tighten across quiet frames and invalidate immediately on resumed motion', () => {
  const f = ringFixture(192, 24);
  try {
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    for (let i = 0; i < 6; i++) f.tick(true);
    assert.ok(f.arena.stats.tightIdle && f.current() > 0 && f.current() < 192);
    assert.equal(f.arena.stats.mapUploadBytes, 0);
    f.assertConservative('tightening');
    f.camera.rotation.y += 1.5; f.tick(true);
    assert.equal(f.current(), 192);
    f.assertConservative('interruption');
    for (let i = 0; i < 8; i++) f.tick(true);
    assert.equal(f.current(), 192);
    assert.ok(f.arena.stats.tightIdle);
    f.assertConservative('settled');
  } finally { f.dispose(); }
});

test('a turn that stops near the reuse limit waits for idle tightening instead of querying twice', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(56, .22, .68);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    for (let i = 0; i < 40; i++) f.tick(true);
    f.camera.rotation.y += .205; f.tick(true);
    const view = (f.arena as any).viewEpoch;
    for (let i = 0; i < 5; i++) {
      f.tick(true);
      assert.equal((f.arena as any).viewEpoch, view);
      assert.equal(f.arena.stats.mapUploadBytes, 0);
    }
    f.tick(true);
    assert.equal((f.arena as any).viewEpoch, view + 1);
    assert.ok(f.arena.stats.tightIdle);
    f.assertConservative('stop near guard');
  } finally { f.dispose(); }
});

test('the first step can consume idle preparation without shifting the center of its visibility guard', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(32, .12);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    for (let i = 0; i < 55; i++) f.tick(true);
    const tested = f.arena.stats.positionBlockTests;
    f.camera.position.x += .35;
    f.camera.rotation.y += .012;
    f.tick(true);
    assert.equal(f.arena.stats.positionBlockTests, tested);
    f.assertConservative('first step');
    for (const x of [.7, 1.05, 1.4, 1.75, 6.1, 15, 23, 24, -31, -33, 85]) {
      f.camera.position.x = x;
      f.tick(true);
      if (x === 1.75) assert.ok(f.current() > 0 && f.current() < 128, 'widen in several frames');
      if (x === 6.1) assert.equal(f.current(), 128, 'drop the prepared list outside its original 6 m limit');
      f.assertConservative(`resumed motion at ${x}`);
    }
    assert.ok(f.arena.stats.positionBlockTests > tested);
  } finally { f.dispose(); }
});

test('packing zone lists at rest leaves live draws intact and honors changes to coverage or pose', () => {
  const f = ringFixture(128, 12);
  try {
    f.meshes.forEach((mesh, i) => mesh.userData.voxelOrigin.set((i >> 2) * 512, 0, (i & 3) * 512));
    f.arena.setZoneMapsEnabled(true);
    f.arena.setViewReuse(32, .225, .64);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    assert.equal(f.arena.pages[0].map.itemSize, 1);
    const prepare = () => {
      for (let i = 0; i < 6; i++) f.tick(true);
      assert.ok(f.arena.stats.tightIdle);
      const maps = f.arena.pages.map(p => p.map.array.slice()), commands = f.commands(), version = f.group.version;
      for (let i = 0; i < 60; i++) f.tick(true);
      assert.equal(f.current(), 0, 'all CPU lists have the stamp for the next motion');
      assert.equal(f.commands(), commands);
      assert.equal(f.group.version, version);
      assert.deepEqual(f.arena.pages.map(p => p.map.array), maps);
    };
    prepare();
    f.assertConservative('stationary');
    const ready = f.arena.stats.positionBlockTests;
    f.camera.position.x += .35; f.camera.rotation.y += .04; f.tick(true);
    assert.equal(f.arena.stats.positionBlockTests, ready);
    assert.equal(f.current(), 128);
    f.assertConservative('walking from rest');
    f.coverage.image.data![0] = 255; f.coverage.needsUpdate = true; f.tick();
    assert.ok(f.arena.stats.coveredFaces > 0);
    prepare();
    f.coverage.image.data![0] = 0; f.coverage.needsUpdate = true;
    f.camera.rotation.y -= .04; f.tick();
    assert.equal(f.arena.stats.coveredFaces, 0);
    f.assertConservative('ownership returned during a prepared turn');
    prepare();
    f.camera.rotation.y += Math.PI; f.tick(true);
    f.assertConservative('facing the other way');
    prepare();
    f.camera.position.set(540, 0, 730); f.tick(true);
    f.assertConservative('teleport');
  } finally { f.dispose(); }
});

test('stationary turn preparation is bounded, preserves tight draws and never survives a guard crossing', () => {
  const f = ringFixture(128, 12);
  try {
    f.arena.setViewReuse(56, .22, .68);
    f.arena.setTightIdleCullingEnabled(true);
    settle(f.arena); f.tick();
    for (let i = 0; i < 6; i++) f.tick(true);
    assert.ok(f.arena.stats.tightIdle);
    const commands = f.commands(), version = f.group.version;
    for (let i = 0; i < 40; i++) f.tick(true);
    assert.equal(f.commands(), commands);
    assert.equal(f.group.version, version);
    const ready = f.arena.stats.positionBlockTests;
    for (let i = 0; i < 10; i++) f.tick(true);
    assert.equal(f.arena.stats.positionBlockTests, ready, 'finished preparation stays idle');
    f.camera.rotation.y += .04; f.tick(true);
    assert.equal(f.arena.stats.positionBlockTests, ready, 'the first turn consumes prepared selections');
    f.assertConservative('prepared turn');
    for (let i = 0; i < 40; i++) f.tick(true);
    f.camera.rotation.y -= 2; f.tick(true);
    assert.ok(f.arena.stats.positionBlockTests > ready);
    f.assertConservative('sudden turn');
    for (let i = 0; i < 40; i++) f.tick(true);
    f.camera.position.set(650, 25, -80); f.tick(true);
    f.assertConservative('translation');
  } finally { f.dispose(); }
});

test('approaching a guard refreshes entries in bounded slices that stay conservative', () => {
  const f = ringFixture(256);
  try {
    settle(f.arena); f.tick(); assert.equal(f.current(), 256);
    let checked = 0, largest = 0, spread = 0, started = -1, finished = -1;
    for (let x = 1; x <= 40; x++) {
      const before = (f.arena as any).viewEpoch, fresh = f.current();
      f.camera.position.x = x; f.tick();
      const epoch = (f.arena as any).viewEpoch, refreshed = epoch === before ? f.current() - fresh : f.current();
      if (epoch !== before && started < 0) started = x;
      if (started >= 0 && finished < 0) { largest = Math.max(largest, refreshed); spread++; if (f.current() === 256) finished = x; }
      checked += f.assertConservative(`x=${x}`);
    }
    assert.equal(started, 24, 'the refresh starts once three quarters of the 32 m guard are used');
    assert.ok(finished < 32, `finished at ${finished}, before the old guard ran out`);
    assert.ok(spread >= 4 && largest <= 64, `spread over ${spread} syncs, at most ${largest} entries in one`);
    assert.ok(checked > 1000);

    f.arena.setProgressiveRefreshEnabled(false); f.camera.position.x = 0; f.tick();
    const reference = (f.arena as any).viewEpoch;
    for (let x = 1; x < 32; x++) { f.camera.position.x = x; f.tick(); }
    assert.equal((f.arena as any).viewEpoch, reference, 'the reference path waits for the guard');
    f.camera.position.x = 32; f.tick(); assert.equal(f.current(), 256, 'and then refreshes everything at once');
  } finally { f.dispose(); }
});

test('staged refresh visits separated parts of the draw list and finishes a partial strip', () => {
  const f = ringFixture(271, 12);
  try {
    settle(f.arena); f.tick();
    const state = f.arena as any;
    const previous = f.commands();
    for (let x = 1; x <= 24; x++) { f.camera.position.x = x; f.tick(true); }
    assert.ok(f.current() > 0 && f.current() < 271);
    assert.equal(f.commands(), previous);
    const fresh = (mesh: VoxelFaceMesh) => state.entries.get(mesh).visibility.view === state.viewEpoch;
    assert.ok(state.hidden.slice(0, 64).some(fresh));
    assert.ok(state.hidden.slice(192, 256).some(fresh), 'dense neighbors should not occupy one entire slice');
    for (let x = 25; x < 32; x++) {
      f.camera.position.x = x; f.tick(true);
      f.assertConservative('refresh with a remainder');
    }
    assert.equal(f.current(), 271);
  } finally { f.dispose(); }
});

test('flight renews the torus displacement guard before a smooth translation consumes it', () => {
  const f = ringFixture(192, 12), eye = new THREE.Vector3();
  try {
    f.arena.setViewReuse(56, .22, .68);
    settle(f.arena);
    f.camera.rotation.y = -Math.PI / 2;
    const state = f.arena as any;
    let initialBound = 0, migrations = 0;
    for (let step = 0; step <= 160; step++) {
      eye.set(8200 + step, 185, 1032 - step);
      setTorusViewCorrection(eye);
      bendTorusPoint(eye.x, eye.y, eye.z, f.camera.position);
      const before = state.viewEpoch;
      f.tick(true);
      if (!step) initialBound = state.localOffset;
      else if (state.viewEpoch !== before) {
        assert.ok(f.current() < 192, `unexpected full refresh at step ${step}`);
        migrations++;
      }
      assert.ok(torusViewOffsetBound(f.camera.position) <= state.localOffset);
    }
    assert.ok(migrations > 3 && torusViewOffsetBound(f.camera.position) > initialBound);
    assert.ok(f.assertConservative('continuous flight') > 0);
  } finally { setTorusViewCorrection(null); f.dispose(); }
});

test('a vertical jump can exhaust only the stale displacement guard during a migration', () => {
  const f = ringFixture(192, 12), eye = new THREE.Vector3(8296, 185, 936);
  try {
    f.arena.setViewReuse(56, .22, .5);
    settle(f.arena);
    f.camera.rotation.y = -Math.PI / 2;
    const state = f.arena as any;
    const move = (y: number) => {
      eye.y = y;
      setTorusViewCorrection(eye);
      bendTorusPoint(eye.x, eye.y, eye.z, f.camera.position);
      f.tick(true);
    };
    move(185);
    const firstBound = state.localOffset, firstPosition = f.camera.position.clone();
    for (let y = 186; y < 225 && f.current() === 192; y++) move(y);
    assert.ok(f.current() < 192);
    const epoch = state.viewEpoch;
    move(235);
    const offset = torusViewOffsetBound(f.camera.position);
    assert.ok(offset > firstBound && offset < state.localOffset);
    assert.ok(firstPosition.distanceTo(f.camera.position) < 56);
    assert.equal(state.viewEpoch, epoch, 'the new query still covers the eye');
    assert.equal(f.current(), 192, 'no draw may retain the stale bound');
    assert.ok(f.assertConservative('accelerated climb') > 0);
  } finally { setTorusViewCorrection(null); f.dispose(); }
});

test('a view that outruns a migration refreshes the remaining entries at once', () => {
  const f = ringFixture(256);
  try {
    settle(f.arena); f.tick();
    for (let x = 1; x <= 24; x++) { f.camera.position.x = x; f.tick(); }
    assert.ok(f.current() < 256, 'a migration is under way');
    // Jump past the previous query's guard (32 m from x=0) but not the new one's.
    f.camera.position.x = 40; f.tick();
    assert.equal(f.current(), 256); f.assertConservative('after the jump');
    // A teleport crosses both guards.
    f.camera.position.set(-500, 30, 200); f.camera.rotation.y = 2; f.tick();
    assert.equal(f.current(), 256); f.assertConservative('after the teleport');
    // Quick turns have no room to spread: they keep one refresh at the guard.
    for (let i = 0; i < 40; i++) {
      const before = (f.arena as any).viewEpoch;
      f.camera.rotation.y += .05; f.tick();
      if ((f.arena as any).viewEpoch !== before) assert.equal(f.current(), 256, 'no partial migration during a quick turn');
      f.assertConservative(`turn ${i}`);
    }
  } finally { f.dispose(); }
});

test('command bundles re-record only when the ordered draws, pipelines or counts change', () => {
  // Soundness over a moving view: a frame without a new recording replays identical commands.
  const f = ringFixture(96, 6);
  try {
    settle(f.arena); f.tick();
    let recorded = 0, replayed = 0, version = f.group.version, commands = f.commands();
    for (let frame = 1; frame <= 400; frame++) {
      f.camera.rotation.y = frame * .021; f.camera.position.x = Math.sin(frame * .05) * 20; f.tick();
      const next = f.commands();
      if (f.group.version !== version) recorded++;
      else { replayed++; assert.equal(next, commands, `frame ${frame}: an unrecorded frame must replay identical commands`); }
      f.assertConservative(`frame ${frame}`);
      version = f.group.version; commands = next;
    }
    assert.ok(recorded > 0 && replayed > recorded, `${recorded} recordings, ${replayed} replays`);
  } finally { f.dispose(); }

  // A block leaving one run moves the next run's map base. Its draw count and
  // order are unchanged, so the recorded commands are reused; the base reaches
  // the shader as a per-object uniform that replays refresh.
  const group = new THREE.BundleGroup(), a = source(64, 0), b = source(32, 512);
  const near = (x: number) => [0, 0, 0, 1, 0, 0, 1, 0, x, x + 1, x, x + 1];
  a.geometry.userData.voxelVisibility = new Float32Array([...near(5), ...near(5), ...near(5), ...near(165)]);
  b.geometry.userData.voxelVisibility = new Float32Array([...near(5), ...near(5)]);
  a.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); a.material = a.userData.maskedMaterial;
  group.add(a, b);
  const data = new Uint8Array(1024 * 128 * 2), coverage = new THREE.DataTexture(data, 1024, 128, THREE.RGFormat);
  const paged = () => {
    const mesh = make(); mesh.userData.opaqueMaterial = mesh.material;
    mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial(); return mesh;
  };
  const arena = new VoxelFaceArena(group, paged), camera = new THREE.Vector3(0, 0, 100), frustum = new THREE.Frustum();
  const tick = () => { arena.setView(camera, frustum, coverage, true); arena.restoreSources(); arena.sync(Infinity); };
  try {
    settle(arena); tick();
    const page = arena.pages[0], second = page.runs.find(run => run.visible && run.material === page.mesh.userData.opaqueMaterial)!;
    const start = ((arena as any).entries.get(b) as { start: number }).start;
    assert.equal(second.userData.voxelArenaBase, 4); assert.equal(page.map.array[4 * 8], start);
    const version = group.version, uploads = page.map.version;
    data[(10 * 1024 + 10) * 2] = 255; coverage.needsUpdate = true; tick(); // covers only a's last block
    assert.equal(arena.stats.coveredFaces, 16);
    assert.equal(second.userData.voxelArenaBase, 3); assert.equal(page.map.array[3 * 8], start, 'the map follows the moved base');
    assert.ok(page.map.version > uploads, 'the moved map span is uploaded');
    assert.equal(group.version, version, 'same draws and counts: the recorded commands are reused');
    data[(10 * 1024 + 10) * 2] = 0; coverage.needsUpdate = true; tick();
    assert.equal(second.userData.voxelArenaBase, 4); assert.equal(group.version, version);
    data[0] = 255; coverage.needsUpdate = true; tick(); // covers a's first three blocks: its draw count changes
    assert.equal(arena.stats.coveredFaces, 48);
    assert.ok(group.version > version, 'a changed draw count records new commands');
  } finally { arena.dispose(); coverage.dispose(); }
});

test('grouped columns coalesce independent mask draws and keep neighbor dependencies', () => {
  const run = (tiles: number[]) => {
    const group = new THREE.BundleGroup();
    const sources = tiles.map((tile, i) => {
      const mesh = source(16, tile * 128);
      mesh.userData.voxelTile = tile;
      mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial();
      if (i % 2) mesh.material = mesh.userData.maskedMaterial;
      group.add(mesh);
      return mesh;
    });
    const arena = new VoxelFaceArena(group, () => {
      const mesh = make();
      mesh.userData.opaqueMaterial = mesh.material;
      mesh.userData.maskedMaterial = new THREE.MeshStandardNodeMaterial();
      return mesh;
    });
    try {
      settle(arena);
      const draws = arena.stats.draws;
      for (const mesh of sources) mesh.material = mesh.userData.opaqueMaterial;
      settle(arena);
      assert.equal(arena.stats.draws, 1);
      return draws;
    } finally { arena.dispose(); }
  };
  assert.equal(run([0, 4, 8, 12]), 2);
  assert.equal(run([0, 0, 1, 1]), 4);
});

test('local map writes skip unchanged entries and preserve exactly the same page contents', t => {
  setWorldProjection('flat');
  t.after(() => setWorldProjection('torus'));
  const run = (local: boolean, compact: boolean) => {
    const group = new THREE.BundleGroup();
    for (const [i, n] of [32, 96, 32].entries()) {
      const mesh = source(n * 16, i * 128);
      mesh.userData.maskedMaterial = mesh.material;
      mesh.geometry.userData.voxelProjection = 'flat';
      const bounds = new Float32Array(n * 12);
      for (let b = 0; b < n; b++) {
        const x = i * 128 + Math.min(4, Math.max(0, b - 12)) * 16;
        bounds.set([0, 0, -500, 1, 0, 0, 0, 2, x + 2, x + 14, 2, 14], b * 12);
      }
      mesh.geometry.userData.voxelVisibility = bounds;
      group.add(mesh);
    }
    const arena = new VoxelFaceArena(group, make);
    const data = new Uint8Array(1024 * 128 * 2);
    const coverage = new THREE.DataTexture(data, 1024, 128, THREE.RGFormat);
    t.after(() => { arena.dispose(); coverage.dispose(); });
    arena.localMapUpdates = local;
    arena.setCompactMapsEnabled(compact);
    const camera = new THREE.Vector3(), frustum = new THREE.Frustum();
    frustum.planes.forEach(p => p.setComponents(0, 0, 0, 1));
    const tick = (index: number) => {
      data.fill(0);
      data[index * 2] = data[(16 + index) * 2] = 255;
      coverage.needsUpdate = true;
      arena.setView(camera, frustum, coverage, true);
      arena.restoreSources();
      arena.sync(Infinity);
    };
    tick(1);
    const page = arena.pages[0];
    page.map.clearUpdateRanges();
    tick(2);
    return { bytes: arena.stats.mapUploadBytes, span: arena.stats.mapSpanBytes, writes: arena.stats.mapWrites, map: page.map.array.slice() };
  };
  for (const compact of [false, true]) {
    const ref = run(false, compact), local = run(true, compact);
    assert.deepEqual(local.map, ref.map);
    assert.equal(ref.writes, 1);
    assert.equal(local.span, ref.bytes);
    assert.equal(local.writes, 2);
    assert.equal(local.bytes, 2 * (compact ? 4 : 8) * 4);
    assert.ok(local.bytes < ref.bytes);
  }
});

test('invalidating terrain depth immediately restores previously occluded faces inside the view guard', () => {
  const f = cullingFixture(true);
  try {
    f.tick();
    const initial = f.arena.stats.visibleFaces;
    assert.ok(initial > 0);
    f.arena.setOcclusion({ occluded: () => true });
    f.tick(f.coverage, true);
    assert.equal(f.arena.stats.occludedFaces, initial);
    assert.equal(f.arena.stats.visibleFaces, 0);
    f.arena.setOcclusion(null);
    f.camera.position.x += .0001;
    f.tick(f.coverage, true);
    assert.equal(f.arena.stats.occludedFaces, 0);
    assert.equal(f.arena.stats.visibleFaces, initial);
  } finally { f.arena.dispose(); f.coverage.dispose(); }
});
