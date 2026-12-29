import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import * as THREE from 'three/webgpu';
import { DistantVoxelLayer, VOXEL_PUBLICATION_BUDGET_BYTES } from '../src/render/DistantVoxelLayer.ts';
import { TerrainHandoff, TERRAIN_FADE_MS } from '../src/render/TerrainHandoff.ts';
import { SurfaceBatch } from '../src/render/SurfaceBatch.ts';
import { bendPoint, setWorldProjection } from '../src/torus/TorusWorld.ts';
import type { SurfaceZoneSnapshot } from '../src/voxel/SurfaceZoneSnapshot.ts';
import { createCooperativeVoxelLodPort, createWorkerVoxelLodPort, type VoxelLodPort, type VoxelLodCommand, type VoxelLodResponse } from '../src/render/VoxelLodService.ts';
import { NodeVoxelLodWorker } from './helpers/voxel-lod-worker.ts';
import type { VoxelLodTile } from '../src/render/VoxelLodPlanner.ts';
import { DEFAULT_VOXEL_TEXTURE_BAKE } from '../src/render/VoxelTextureBake.ts';

function source(revision = 1, tint = 128, count = 128): SurfaceZoneSnapshot {
  return { zoneX: 16, zoneZ: 2, seed: 42, terrainGeneratorVersion: 3, sourceTerrainRevision: revision,
    zoneSizeChunks: 32, samplesPerChunkAxis: 16, sampleSize: 1,
    heightsMicro: new Uint16Array(0), colors: new Uint8Array(0),
    voxelMips: [1, 2, 4, 8, 16, 32, 64].map(cellSize => {
      const faces = new Uint8Array((cellSize === 1 ? count : 2) * 16), view = new DataView(faces.buffer);
      for (let i = 0; i < faces.length / 16; i++) {
        view.setUint16(i * 16, Math.floor(i / (faces.length / 32)) * 128 * 8, true);
        view.setUint16(i * 16 + 2, 64 * 8, true);
        view.setUint16(i * 16 + 6, cellSize * 8, true); view.setUint16(i * 16 + 8, cellSize * 8, true);
        faces[i * 16 + 10] = 3; faces[i * 16 + 11] = 1;
        faces.set([tint, 192, 255], i * 16 + 12);
      }
      return { cellSize, faces };
    }) };
}
const camera = bendPoint(8200, 120, 1032), frustum = new THREE.Frustum();

for (const backend of ['worker', 'synchronous'] as const) test(`${backend} baked colors survive updates, arena switches, pool changes and disable`, async t => {
  setWorldProjection('flat');t.after(()=>setWorldProjection('torus'));
  const handoff=new TerrainHandoff(),layer=new DistantVoxelLayer(handoff.texture,backend==='worker'?{workerFactory:()=>new NodeVoxelLodWorker()}:{synchronous:true});
  const snapshot=source(1,128,64); snapshot.voxelMips=snapshot.voxelMips!.slice(0,1);
  const faces=snapshot.voxelMips[0].faces, data=new DataView(faces.buffer);
  for(let i=0;i<64;i++){
    data.setUint16(i*16,(i%8)*8,true);data.setUint16(i*16+4,Math.floor(i/8)*8,true);
    faces.set([i*3,128,240],i*16+12);
  }
  const visible=new THREE.Frustum();visible.planes.forEach(p=>p.setComponents(0,0,0,1));
  const update=()=>layer.updateView(visible,new THREE.Vector3(10000,1000,3000),720,1,32768,100000);
  const settle=async()=>{const deadline=performance.now()+10000;do{update();await delay(4);assert.ok(performance.now()<deadline);}
    while(layer.hasPendingWork||layer.hasPendingTransitions);};
  let config={...DEFAULT_VOXEL_TEXTURE_BAKE,textureProxyEnabled:true};
  try{
    layer.setTextureBakeSettings(config);layer.setMergedBuffersEnabled(true);update();layer.install(snapshot);await settle();
    assert.equal(layer.group.userData.voxelTextureStats.used,1);
    assert.equal(layer.group.userData.voxelArenaStats.residentFaces,1);
    layer.setMergedBuffersEnabled(false);assert.equal(layer.group.userData.voxelTextureStats.used,1);
    const mesh=layer.group.children.find(m=>m.userData.voxelArenaCompatible) as THREE.Mesh;
    assert.equal(mesh.geometry.userData.voxelBakeLayer,1);assert.equal(mesh.geometry.getAttribute('voxelDirection').getX(0),131);
    layer.setMergedBuffersEnabled(true);await settle();
    for(const patch of [{textureProxyEdge:16},{textureProxyBudgetMiB:8},{textureProxyLinear:true}]){
      config={...config,...patch};layer.setTextureBakeSettings(config);await settle();assert.equal(layer.group.userData.voxelTextureStats.used,1);
    }
    layer.setTextureBakeSettings({...config,textureProxyEnabled:false});await settle();
    assert.equal(layer.group.userData.voxelTextureStats,null);assert.equal(layer.group.userData.voxelArenaStats.residentFaces,64);
    layer.setTextureBakeSettings(config);await settle();assert.equal(layer.group.userData.voxelTextureStats!.used,1);
    layer.install({...snapshot,sourceTerrainRevision:2});update();
    layer.setTextureBakeSettings({...config,textureProxyEnabled:false});update();
    layer.setTextureBakeSettings(config);await settle();assert.equal(layer.group.userData.voxelTextureStats!.used,1);
    layer.removeZone(16,2);assert.equal(layer.group.userData.voxelTextureStats!.used,0);
  }finally{layer.dispose();handoff.texture.dispose();}
});
for (const backend of ['worker', 'cooperative'] as const) test(`${backend} switches projection with resident terrain and fresh culling metadata`, async t => {
  t.after(() => setWorldProjection('torus'));
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => backend === 'worker'
    ? new NodeVoxelLodWorker() : createCooperativeVoxelLodPort() });
  layer.setIdleMaintenanceEnabled(true);
  const visible = new THREE.Frustum();
  for (const plane of visible.planes) plane.set(new THREE.Vector3(), 1);
  const update = () => layer.updateView(visible, bendPoint(8200, 120, 1032), 720, 1, 32768, 100000);
  async function settleProjection() {
    const deadline = performance.now() + 10000;
    do {
      update();
      assert.ok(performance.now() < deadline, 'the new projection must finish without camera motion');
      await delay(4);
    } while (layer.hasPendingWork || layer.hasPendingTransitions);
  }
  try {
    layer.setMergedBuffersEnabled(true); layer.install(source());
    await settleProjection();
    for (const mode of ['flat', 'torus', 'flat'] as const) {
      const old = [...layer.group.children];
      setWorldProjection(mode); update();
      assert.ok(old.every(mesh => layer.group.children.includes(mesh)), 'switching must retain published geometry');
      assert.ok(layer.group.userData.voxelArenaStats.visibleFaces > 0, 'stale cones must not hide the world during preparation');
      await settleProjection();
      const sources = layer.group.children.filter(mesh => mesh.userData.voxelArenaCompatible) as THREE.Mesh[];
      assert.ok(sources.length > 0);
      for (const mesh of sources) {
        assert.equal(mesh.geometry.userData.voxelProjection, mode);
        const data = mesh.geometry.userData.voxelVisibility as Float32Array;
        if (mode === 'flat') {
          assert.ok(data[0] >= 8192);
          assert.ok(Math.abs(data[5] - 1) < .001, 'flat top faces have a positive Y normal');
        } else assert.ok(data[0] < 0);
      }
      assert.equal(layer.hasZone(16, 2), true);
      assert.ok(layer.group.userData.voxelArenaStats.visibleFaces > 0);
    }
    // Switch again before the worker can publish its previous request.
    setWorldProjection('torus'); update();
    setWorldProjection('flat'); update();
    await settleProjection();
    for (const mesh of layer.group.children as THREE.Mesh[]) if (mesh.userData.voxelArenaCompatible) {
      assert.equal(mesh.geometry.userData.voxelProjection, 'flat');
    }
    assert.equal(layer.preparationError, null);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

function tick(layer: DistantVoxelLayer, area = 1, budget = 100000) {
  layer.updateView(frustum, camera, 720, area, 32768, budget);
}
test('empty layers do not start workers or advertise pending work', () => {
  const handoff = new TerrainHandoff();
  let creations = 0;
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => {
    creations++; return createCooperativeVoxelLodPort();
  } });
  try {
    tick(layer); tick(layer, 64);
    assert.equal(creations, 0);
    assert.equal(layer.hasPendingWork, false);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});
async function drain(layer: DistantVoxelLayer, area = 1, budget = 100000) {
  const deadline = performance.now() + 10000;
  do {
    tick(layer, area, budget);
    assert.ok(performance.now() < deadline, 'streaming must make progress without further camera movement');
    if (layer.hasPendingWork) await delay(4);
  } while (layer.hasPendingWork);
  await delay(TERRAIN_FADE_MS + 10); tick(layer, area, budget);
}
function geometryDigest(layer: DistantVoxelLayer) {
  const hash = createHash('sha256');
  for (const mesh of [...layer.group.children].sort((a, b) => a.name.localeCompare(b.name)) as THREE.Mesh<THREE.InstancedBufferGeometry>[]) {
    assert.ok(!mesh.name.includes('previous'), 'comparison requires settled fades');
    hash.update(mesh.name);
    for (const name of ['voxelOffset', 'voxelSpan', 'voxelDirection', 'voxelEmission', 'color']) {
      const attribute = mesh.geometry.getAttribute(name), array = attribute.array;
      hash.update(new Uint8Array(array.buffer, array.byteOffset,
        mesh.geometry.instanceCount * attribute.itemSize * array.BYTES_PER_ELEMENT));
    }
  }
  return hash.digest('hex');
}

function blobSource(revision = 1, tint = 128, count = 128): SurfaceZoneSnapshot {
  const { voxelMips, ...zone } = source(revision, tint, count);
  return { ...zone, voxelBlobMips: voxelMips!.map(({ cellSize, faces }) => ({
    cellSize, faces: new Blob([faces.slice()]),
  })) };
}

test('worker and cooperative retries publish the same voxel bytes from immutable source slices', async () => {
  const handoff = new TerrainHandoff();
  let port: VoxelLodPort;
  const reference = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => port = new NodeVoxelLodWorker() });
  try {
    const snapshot = blobSource(1, 175, 17001);
    const first = snapshot.voxelBlobMips![0].faces;
    assert.ok(first.size > 256 * 1024);
    layer.install(snapshot);
    reference.install(source(1, 175, 17001));
    await Promise.all([drain(layer), drain(reference)]);
    assert.ok(layer.group.children.length > 0);
    const expected = geometryDigest(reference);
    assert.equal(geometryDigest(layer), expected);
    port!.onerror?.({ message: 'fixture: lost worker after a complete build' });
    await drain(layer);
    assert.equal(layer.group.userData.voxelLodWorkStats.backend, 'cooperative');
    assert.equal(geometryDigest(layer), expected);
    layer.setActive(false);
    layer.setActive(true);
    await drain(layer);
    assert.equal(geometryDigest(layer), expected);
    assert.equal((await first.arrayBuffer()).byteLength, 17001 * 16);
  } finally { layer.dispose(); reference.dispose(); handoff.texture.dispose(); }
});

test('a rejected immutable read retries the original source and never installs a partial level', async () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const reference = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const snapshot = blobSource();
  const part = snapshot.voxelBlobMips![0].faces;
  const read = part.arrayBuffer.bind(part);
  let attempts = 0;
  part.arrayBuffer = async () => {
    if (!attempts++) throw new Error('fixture: transient read failure');
    assert.equal(layer.group.children.length, 0);
    return read();
  };
  try {
    layer.install(snapshot);
    reference.install(source());
    await Promise.all([drain(layer), drain(reference)]);
    assert.equal(attempts, 2);
    assert.equal(layer.group.userData.voxelLodWorkStats.backend, 'cooperative');
    assert.ok(reference.group.children.length);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
  } finally { layer.dispose(); reference.dispose(); handoff.texture.dispose(); }
});

test('a slow voxel read cannot block a replacement or overwrite its result', async () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const obsolete = blobSource(1, 41);
  const delayed = obsolete.voxelBlobMips![0].faces;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const read = delayed.arrayBuffer.bind(delayed);
  let started = false;
  delayed.arrayBuffer = async () => { started = true; await gate; return read(); };
  try {
    layer.install(obsolete);
    for (let i = 0; i < 6; i++) { tick(layer); await delay(4); }
    assert.equal(started, true);
    assert.equal(layer.group.children.length, 0);
    layer.install(blobSource(2, 219));
    await drain(layer);
    assert.ok(layer.group.children.length > 0);
    const expected = geometryDigest(layer);
    for (const mesh of layer.group.children as THREE.Mesh[]) assert.equal(mesh.geometry.getAttribute('color').getX(0), 219 / 255);
    finish();
    await delay(10); tick(layer);
    assert.equal(geometryDigest(layer), expected);
    assert.equal(layer.hasPendingWork, false);
  } finally { finish(); layer.dispose(); handoff.texture.dispose(); }
});

test('hidden settled tiles finish arena publication before the first camera turn', async () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { synchronous: true });
  const visible = new THREE.Frustum();
  for (const plane of visible.planes) plane.set(new THREE.Vector3(), 1);
  const hidden = visible.clone(); hidden.planes[0].constant = -10000;
  const update = (view: THREE.Frustum) => layer.updateView(view, camera, 720, 1, 32768, 100000);
  try {
    update(hidden); layer.setMergedBuffersEnabled(true); layer.install(source());
    await delay(TERRAIN_FADE_MS + 10);
    for (let i = 0; i < 100; i++) {
      update(hidden);
      if (!layer.hasPendingWork && !layer.hasPendingTransitions) break;
    }
    assert.equal(layer.hasPendingWork, false);
    const stats = layer.group.userData.voxelArenaStats;
    assert.ok(stats.residentFaces > 0, 'offscreen unowned faces must already reside in shared storage');
    assert.equal(stats.visibleFaces, 0);
    const sources = layer.group.children.filter(mesh => mesh.userData.voxelArenaCompatible) as THREE.Mesh[];
    assert.ok(sources.every(mesh => mesh.material === mesh.userData.opaqueMaterial));
    assert.ok(sources.every(mesh => !mesh.geometry.getAttribute('voxelOffset')));
    const pages = stats.pages, faces = stats.residentFaces;
    update(visible);
    assert.equal(stats.pages, pages, 'turning must not create more GPU pages');
    assert.equal(stats.residentFaces, faces);
    assert.equal(stats.copyFaces, 0, 'turning must not repack resident faces');
    assert.equal(layer.hasPendingWork, false);
    assert.ok(stats.visibleFaces > 0);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

for (const backend of ['worker', 'cooperative'] as const) test(`${backend} preserves geometry, budgets and rotation residency`, async () => {
  const handoff = new TerrainHandoff(), snapshot = source();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => backend === 'worker'
    ? new NodeVoxelLodWorker() : createCooperativeVoxelLodPort() });
  const reference = new DistantVoxelLayer(handoff.texture, { synchronous: true });
  try {
    layer.install(snapshot);
    assert.equal(layer.hasZone(16, 2), false, 'queued input must not claim render coverage');
    assert.equal(layer.group.children.length, 0, 'install must not synchronously index or publish');
    reference.install(snapshot);
    await drain(layer); await drain(reference);
    assert.equal(layer.hasZone(16, 2), true);
    assert.deepEqual(layer.group.userData.voxelLodStats, reference.group.userData.voxelLodStats);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
    assert.equal(snapshot.voxelMips![0].faces.length, 128 * 16, 'source buffers must not be detached');
    const publications = layer.group.userData.voxelLodWorkStats.publications;
    const backwards = frustum.clone(); backwards.planes[0].constant -= 10000;
    layer.updateView(backwards, camera, 720, 1, 32768, 100000);
    assert.equal(layer.hasPendingWork, false);
    assert.equal(layer.group.userData.voxelLodWorkStats.publications, publications);
    assert.ok(layer.group.children.every(mesh => !mesh.visible), 'turns affect culling immediately');
    await drain(layer, 1, 2); await drain(reference, 1, 2);
    assert.ok(layer.group.userData.voxelLodStats.effectiveAreaPx2 > 1);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
    await drain(layer); await drain(reference);
    assert.equal(layer.group.userData.voxelLodStats.effectiveAreaPx2, 1);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
  } finally { layer.dispose(); reference.dispose(); handoff.texture.dispose(); }
});

test('empty worlds warm both shared page programs before the first offline zone arrives', () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { synchronous: true });
  const view = new THREE.Frustum();
  for (const plane of view.planes) plane.set(new THREE.Vector3(), 1);
  try {
    layer.setMergedBuffersEnabled(true);
    const end = layer.beginProgramWarmup();
    const warm = layer.group.children.filter(mesh => mesh.userData.voxelArena) as THREE.Mesh<THREE.InstancedBufferGeometry, THREE.Material>[];
    assert.equal(warm.length, 2);
    const keys = new Set(warm.map(mesh => mesh.material.customProgramCacheKey()));
    assert.equal(keys.size, 2);
    let disposed = 0;
    for (const mesh of warm) {
      const page = mesh.userData.voxelArenaPage;
      assert.equal(page.map.itemSize, 1);
      assert.equal(page.data.count, 64);
      assert.ok(page.data.array.every((v: number) => v === 0));
      assert.equal(mesh.geometry.instanceCount, 1);
      mesh.material.addEventListener('dispose', () => disposed++);
    }
    layer.updateView(view, camera, 720, 1, 32768, 100000);
    assert.equal(layer.group.userData.voxelArenaStats.pages, 0);
    assert.equal(layer.group.userData.voxelArenaStats.residentFaces, 0);
    end(); end();
    assert.equal(layer.group.children.length, 0);
    assert.equal(disposed, 0);
    const again = layer.beginProgramWarmup();
    assert.ok(warm.every(mesh => mesh.parent === layer.group));
    again();
    layer.install(source());
    for (let i = 0; i < 20; i++) layer.updateView(view, camera, 720, 1, 32768, 100000);
    const real = layer.group.children.find(mesh => mesh.userData.voxelArena)!;
    assert.ok(real && !warm.includes(real as typeof warm[number]));
    assert.deepEqual(keys, new Set([real.userData.maskedMaterial.customProgramCacheKey(),
      real.userData.opaqueMaterial.customProgramCacheKey()]));
    assert.notEqual(real.userData.voxelArenaPage, warm[0].userData.voxelArenaPage);
    layer.setMergedBuffersEnabled(false);
    assert.equal(disposed, 2);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('entry warm-up draws one empty face with each source material and leaves no trace', () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { synchronous: true });
  const view = new THREE.Frustum();
  for (const plane of view.planes) plane.set(new THREE.Vector3(), 1);
  try {
    layer.updateView(view, camera, 720, 1, 32768, 100000); layer.setMergedBuffersEnabled(true); layer.install(source());
    for (let i = 0; i < 20; i++) layer.updateView(view, camera, 720, 1, 32768, 100000);
    const before = [...layer.group.children], stats = { ...layer.group.userData.voxelArenaStats };
    const end = layer.beginProgramWarmup();
    const warm = layer.group.children.filter(mesh => !before.includes(mesh) && !mesh.userData.voxelArena) as THREE.Mesh<THREE.InstancedBufferGeometry>[];
    assert.equal(warm.length, 2);
    for (const key of ['position', 'normal', 'index']) {
      const [one, two] = warm.map(({ geometry }) => key === 'index' ? geometry.index! : geometry.getAttribute(key));
      assert.notEqual(one, two, 'individual GPU buffer ownership');
      assert.equal(one.array, two.array, 'shared immutable quad data');
    }
    assert.notEqual(warm[0].geometry.getAttribute('voxelSpan').array, warm[1].geometry.getAttribute('voxelSpan').array);
    const real = before.find(mesh => mesh.userData.opaqueMaterial && !mesh.userData.voxelArena)!;
    assert.deepEqual(new Set(warm.map(mesh => mesh.material)),
      new Set([real.userData.opaqueMaterial, real.userData.maskedMaterial]), 'the materials fading tiles draw with');
    for (const mesh of warm) {
      assert.equal(mesh.geometry.instanceCount, 1);
      assert.deepEqual(Array.from(mesh.geometry.getAttribute('voxelSpan').array), [0, 0], 'a collapsed face covers no pixel');
      assert.equal(mesh.userData.voxelArenaCompatible, false, 'shared storage never adopts it');
      assert.equal((mesh.material as THREE.Material).userData.retainProgram, true);
    }
    layer.updateView(view, camera, 720, 1, 32768, 100000);
    assert.equal(layer.group.userData.voxelArenaStats.residentFaces, stats.residentFaces);
    end(); end();
    layer.updateView(view, camera, 720, 1, 32768, 100000);
    assert.deepEqual(new Set(layer.group.children.filter(mesh => !mesh.userData.voxelArena)),
      new Set(before.filter(mesh => !mesh.userData.voxelArena)));
    assert.equal(layer.group.userData.voxelArenaStats.residentFaces, stats.residentFaces);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('replacement retains coverage, rejects stale revisions and remove/reinstall cannot resurrect old output', async () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => new NodeVoxelLodWorker() });
  try {
    layer.install(source(1, 30)); await drain(layer);
    const before = [...layer.group.children];
    layer.install(source(2, 90)); tick(layer);
    assert.ok(before.every(mesh => layer.group.children.includes(mesh)), 'old geometry survives preparation');
    assert.equal(layer.hasZone(16, 2), true);
    layer.install(source(3, 180)); layer.install(source(2, 60));
    await drain(layer);
    for (const mesh of layer.group.children as THREE.Mesh[]) assert.equal(mesh.geometry.getAttribute('color').getX(0), 180 / 255);
    layer.install(source(4, 45)); tick(layer);
    layer.removeZone(16, 2);
    assert.equal(layer.group.children.length, 0);
    layer.install(source(5, 220)); await drain(layer);
    for (const mesh of layer.group.children as THREE.Mesh[]) assert.equal(mesh.geometry.getAttribute('color').getX(0), 220 / 255);
    layer.setActive(false); layer.removeZone(16, 2); layer.setActive(true);
    tick(layer);
    assert.equal(layer.group.children.length, 0);
    assert.equal(layer.hasPendingWork, false);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('worker creation and runtime failures fall back without abandoning pending terrain', async () => {
  for (const failure of ['creation', 'runtime'] as const) {
    let port: VoxelLodPort;
    const handoff = new TerrainHandoff();
    const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => {
      if (failure === 'creation') throw new Error('fixture: workers unavailable');
      return port = { onmessage: null, onerror: null, postMessage() {}, terminate() {} };
    } });
    try {
      layer.install(source()); tick(layer);
      if (failure === 'runtime') port!.onerror?.({ message: 'fixture: worker lost' });
      await drain(layer);
      assert.equal(layer.group.userData.voxelLodWorkStats.backend, 'cooperative');
      assert.equal(layer.hasZone(16, 2), true);
      assert.equal(layer.preparationError, null, 'successful cooperative fallback must not block entry');
    } finally { layer.dispose(); handoff.texture.dispose(); }
  }
});

for (const makeSource of [source, blobSource]) {
  test(`${makeSource.name} transfers are bounded across mip levels and identical sources do no work`, () => {
    const commands: VoxelLodCommand[] = [], handoff = new TerrainHandoff();
    const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => ({
      onmessage: null, onerror: null, postMessage(command) { commands.push(command); }, terminate() {},
    }) });
    const snapshot = makeSource(1, 128, 50001);
    // A partial final packet from the first mip must reduce the next mip's budget.
    if (snapshot.voxelMips) snapshot.voxelMips[1].faces = snapshot.voxelMips[0].faces;
    else snapshot.voxelBlobMips![1].faces = snapshot.voxelBlobMips![0].faces;
    try {
      layer.install(snapshot);
      assert.equal(commands.length, 0, 'no full snapshot clone at install time');
      let sent = 0;
      for (let i = 0; i < 50 && !commands.some(command => command.type === 'end'); i++) {
        commands.length = 0; tick(layer);
        let bytes = 0;
        for (const command of commands) {
          const size = command.type === 'part' ? command.bytes.byteLength : command.type === 'blobPart' ? command.bytes.size : 0;
          assert.ok(size <= 256 * 1024);
          bytes += size;
        }
        assert.ok(bytes <= 512 * 1024 && bytes <= VOXEL_PUBLICATION_BUDGET_BYTES);
        sent += bytes;
      }
      assert.ok(commands.some(command => command.type === 'end'));
      assert.equal(sent, (2 * 50001 + 5 * 2) * 16);
      commands.length = 0;
      layer.install({ ...snapshot }); tick(layer);
      assert.ok(!commands.some(command => command.type === 'begin'), 'same retained source skips reindexing');
    } finally { layer.dispose(); handoff.texture.dispose(); }
  });
}

test('copying LOD ports reuse full packets without detaching or cloning neighboring source bytes', () => {
  const handoff = new TerrainHandoff(), snapshot = source(1, 128, 60001);
  const mip = snapshot.voxelMips![0];
  const original = mip.faces.slice(), backing = new Uint8Array(original.length + 32);
  backing.fill(234); backing.set(original, 16);
  mip.faces = backing.subarray(16, 16 + original.length);
  const received = new Uint8Array(original.length), fullPackets = new Set<ArrayBufferLike>();
  let complete = false, sent = 0;
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => ({
    copiesSourceParts: true, onmessage: null, onerror: null, terminate() {},
    postMessage(message, transfer = []) {
      if (message.type === 'end') complete = true;
      if (message.type !== 'part') return;
      assert.equal(message.bytes.byteLength, message.bytes.buffer.byteLength);
      if (message.bytes.length === 256 * 1024) fullPackets.add(message.bytes.buffer);
      const copy = structuredClone(message, { transfer });
      if (!copy.level) { received.set(copy.bytes, copy.offset); sent += copy.bytes.length; }
    },
  }) });
  try {
    layer.install(snapshot);
    for (let i = 0; i < 50 && !complete; i++) tick(layer);
    assert.ok(complete);
    assert.equal(fullPackets.size, 1);
    assert.equal(sent, original.length);
    assert.deepEqual(received, original);
    assert.deepEqual(mip.faces, original);
    assert.equal(backing[0], 234);
    assert.equal(backing.at(-1), 234);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('prepared publication adopts arrays and never hides an unbudgeted third generation', () => {
  const root = new THREE.Group();
  const batch = new SurfaceBatch(root, 'prepared', new THREE.Sphere(), () =>
    new THREE.Mesh(new THREE.InstancedBufferGeometry(), new THREE.MeshStandardNodeMaterial()));
  const a = new THREE.InstancedBufferAttribute(new Uint16Array([1, 2, 3]), 3);
  const b = new THREE.InstancedBufferAttribute(new Uint16Array([4, 5, 6]), 3);
  try {
    batch.submitPrepared({ voxelOffset: a }, 1, false, 0);
    assert.equal(batch.top.geometry.getAttribute('voxelOffset'), a);
    const old = batch.top;
    batch.submitPrepared({ voxelOffset: b }, 1, true, 10);
    assert.equal(old.geometry.getAttribute('voxelOffset'), a);
    assert.equal(batch.submitPrepared({ voxelOffset: a }, 1, true, 20), false);
    batch.advance(TERRAIN_FADE_MS + 11);
    assert.equal(batch.top.geometry.getAttribute('voxelOffset'), b);
    assert.equal(root.children.length, 1);
  } finally { batch.dispose(); }
});

test('publication obeys the byte budget across frames and empty tiles clear old coverage', async () => {
  let port: VoxelLodPort;
  const commands: VoxelLodCommand[] = [], handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => port = {
    onmessage: null, onerror: null, postMessage(command) { commands.push(command); }, terminate() {},
  } });
  try {
    layer.install(source()); tick(layer);
    const begin = commands.find(command => command.type === 'begin')!;
    const build = commands.find(command => command.type === 'build')!;
    assert.ok(begin.type === 'begin' && build.type === 'build');
    const tiles: VoxelLodTile[] = [0, 1, 2].map(tile => ({ key: begin.key, token: begin.token, tile,
      count: 30000, bounds: [0, 0, 0, 100], flatBounds: [0, 128, 0, 128],
      offset: new Uint16Array(90000), span: new Uint16Array(60000),
      color: new Uint8Array(90000), direction: new Uint8Array(30000), emission: new Uint8Array(30000) }));
    const first = tiles[0];
    port!.onmessage?.({ data: { type: 'tiles', id: build.id, tiles } });
    const switching = () => layer.updateView(frustum, camera, 720, 1, 32768, 100000, false, true);
    switching();
    assert.ok(layer.group.userData.voxelLodWorkStats.publications > 0, 'never delay the first far terrain');
    assert.ok(layer.group.userData.voxelLodWorkStats.publications < 3, '1.35 MB cannot all publish in one frame');
    for (let i = 0; i < 10 && layer.group.userData.voxelLodWorkStats.publications < 3; i++) {
      tick(layer);
      assert.ok(layer.group.userData.voxelLodWorkStats.publicationBytes <= VOXEL_PUBLICATION_BUDGET_BYTES);
    }
    assert.equal(layer.group.userData.voxelLodWorkStats.publications, 3);
    assert.ok(commands.some(command => command.type === 'ack'));
    const empty = { ...first, count: 0, offset: new Uint16Array(0), span: new Uint16Array(0),
      color: new Uint8Array(0), direction: new Uint8Array(0), emission: new Uint8Array(0) };
    port!.onmessage?.({ data: { type: 'tiles', id: build.id, tiles: [empty] } });
    switching();
    assert.equal(layer.group.userData.voxelLodWorkStats.pendingTiles, 1);
    assert.equal(commands.filter(command => command.type === 'ack').length, 1);
    switching();
    assert.equal(layer.group.userData.voxelLodWorkStats.pendingTiles, 0, 'only defer one frame per packet');
    assert.equal(commands.filter(command => command.type === 'ack').length, 2);
    await delay(TERRAIN_FADE_MS + 10); tick(layer);
    assert.ok(!layer.group.children.some(mesh => mesh.name.includes(':0:')), 'removed geometry fades out completely');
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('a linked zone waits for its shared blob even after the original zone is removed', async () => {
  const handoff = new TerrainHandoff(), snapshot = blobSource(1, 211);
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const reference = new DistantVoxelLayer(handoff.texture, { workerFactory: createCooperativeVoxelLodPort });
  const delayed = snapshot.voxelBlobMips![0].faces;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const read = delayed.arrayBuffer.bind(delayed);
  let reads = 0;
  delayed.arrayBuffer = async () => { reads++; await gate; return read(); };
  try {
    layer.install({ ...snapshot, zoneX: 17 });
    layer.install(snapshot);
    for (let i = 0; i < 6; i++) { tick(layer); await delay(4); }
    layer.removeZone(17, 2);
    for (let i = 0; i < 6; i++) { tick(layer); await delay(4); }
    assert.equal(reads, 1);
    assert.equal(layer.group.children.length, 0);
    finish();
    reference.install(source(1, 211));
    await Promise.all([drain(layer), drain(reference)]);
    assert.ok(reference.group.children.length > 0);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
  } finally { finish(); layer.dispose(); reference.dispose(); handoff.texture.dispose(); }
});

test('shared immutable sources survive alias removal and continue using live sources', async () => {
  const handoff = new TerrainHandoff(), snapshot = source();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => new NodeVoxelLodWorker() });
  try {
    layer.install(snapshot);
    layer.install({ ...snapshot, zoneX: 17 });
    await drain(layer);
    assert.ok(layer.hasZone(16, 2) && layer.hasZone(17, 2));
    layer.removeZone(17, 2);
    layer.install({ ...snapshot, zoneX: 18 });
    await drain(layer);
    assert.ok(layer.hasZone(16, 2) && layer.hasZone(18, 2));
    assert.equal(layer.group.userData.voxelLodWorkStats.error, '');
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('shared coarse mips use each snapshot’s own height bounds, including replacements', async () => {
  const handoff = new TerrainHandoff(), snapshot = source();
  snapshot.voxelMips = snapshot.voxelMips!.slice(-1);
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => new NodeVoxelLodWorker() });
  const install = (zoneX: number, high: number) => {
    const bounds = new Uint16Array(256 * 6);
    bounds.set([0, 0, 0, 512, high, 512]);
    layer.install({ ...snapshot, zoneX, voxelSummary: { low: 0, high, bounds } });
  };
  const settledHeights = async () => {
    const deadline = performance.now() + 10000;
    do {
      layer.updateView(frustum, camera, 720, 48, 32768, 100000, true);
      await delay(5);
      assert.ok(performance.now() < deadline);
    } while (layer.hasPendingWork || layer.hasPendingTransitions);
    return [16, 17].map(x => layer['zones'].get(`${x},2`)!.batches.get(0)!.top.geometry.getAttribute('voxelOffset').getY(0));
  };
  try {
    install(16, 80); install(17, 192);
    assert.deepEqual(await settledHeights(), [80, 192]);
    install(16, 80); install(17, 224);
    assert.deepEqual(await settledHeights(), [80, 224]);
    assert.equal(layer.preparationError, null);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('movement coalesces behind an in-flight build and settles at the latest view', async () => {
  const handoff = new TerrainHandoff();
  const layer = new DistantVoxelLayer(handoff.texture, { workerFactory: () => new NodeVoxelLodWorker() });
  const reference = new DistantVoxelLayer(handoff.texture);
  try {
    const snapshot = source(1, 128, 10000);
    layer.install(snapshot); reference.install(snapshot);
    for (let i = 0; i < 30; i++) {
      layer.updateView(frustum, bendPoint(8000 + i * 8, 120, 1032), 720, 1, 32768, 100000);
      await delay(2);
    }
    await drain(layer); await drain(reference);
    assert.equal(layer.hasPendingWork, false);
    assert.equal(geometryDigest(layer), geometryDigest(reference));
  } finally { layer.dispose(); reference.dispose(); handoff.texture.dispose(); }
});


test('browser worker port forwards transfers and events and detaches handlers on termination', () => {
  const sent: Array<{ command: unknown; transfer: Transferable[] | StructuredSerializeOptions | undefined }> = [];
  let terminated = false;
  const worker = {
    onmessage: null as ((event: MessageEvent<VoxelLodResponse>) => void) | null,
    onerror: null as ((event: ErrorEvent) => void) | null,
    postMessage(command: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
      sent.push({ command, transfer });
    },
    terminate() { terminated = true; },
  } satisfies Pick<Worker, 'onmessage' | 'onerror' | 'postMessage' | 'terminate'>;
  const port = createWorkerVoxelLodPort(worker);
  const replies: VoxelLodResponse[] = [], errors: string[] = [];
  port.onmessage = event => replies.push(event.data);
  port.onerror = event => errors.push(event.message);
  const bytes = new Uint8Array([1, 2, 3]);
  const command: VoxelLodCommand = { type: 'part', key: 'zone', token: 1, level: 0, offset: 0, bytes };
  port.postMessage(command, [bytes.buffer]);
  assert.deepEqual(sent, [{ command, transfer: [bytes.buffer] }]);
  worker.onmessage?.(new MessageEvent('message', { data: { type: 'tiles', id: 1, tiles: [] } }));
  // Node lacks ErrorEvent; the adapter reads only the browser event's message.
  const failure = Object.assign(new Event('error'), { message: 'worker failed', filename: '', lineno: 0, colno: 0, error: null });
  worker.onerror?.(failure);
  assert.deepEqual(replies, [{ type: 'tiles', id: 1, tiles: [] }]);
  assert.deepEqual(errors, ['worker failed']);
  port.terminate();
  assert.equal(terminated, true);
  assert.equal(worker.onmessage, null);
  assert.equal(worker.onerror, null);
});

test('flat culling reference switches rebuild a stationary layer and survive arena recreation', async t => {
  t.after(() => setWorldProjection('torus'));
  setWorldProjection('flat');
  const handoff = new TerrainHandoff(), layer = new DistantVoxelLayer(handoff.texture, {synchronous:true});
  const viewCamera = new THREE.PerspectiveCamera(70,16/9,.1,1024);
  viewCamera.position.set(8200,120,900);viewCamera.updateMatrixWorld(true);
  const view = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(viewCamera.projectionMatrix,viewCamera.matrixWorldInverse));
  const update = () => layer.updateView(view,viewCamera.position,720,1,1024,100000);
  try {
    layer.setMergedBuffersEnabled(true);layer.install(source());update();
    await delay(TERRAIN_FADE_MS+10);
    for(let n=0;n<100;n++){update();if(!layer.hasPendingWork&&!layer.hasPendingTransitions)break;}
    const stats=layer.group.userData.voxelArenaStats;
    assert.ok(stats.residentFaces>0);assert.equal(stats.visibleFaces,0,'production removes near geometry behind the camera');
    layer.setFlatBlockCullingEnabled(false);update();assert.ok(stats.visibleFaces>0,'reference switch refreshes stationary commands');
    layer.setFlatBlockCullingEnabled(true);update();assert.equal(stats.visibleFaces,0);
    layer.setFlatBlockCullingEnabled(false);layer.setMergedBuffersEnabled(false);layer.setMergedBuffersEnabled(true);
    for(let n=0;n<100;n++){update();if(!layer.hasPendingWork)break;}
    assert.ok(layer.group.userData.voxelArenaStats.visibleFaces>0,'recreated arena keeps the reference choice');
  }finally{layer.dispose();handoff.texture.dispose();}
});

test('fixed-cell benchmark preserves detail and rejects insufficient budget', () => {
  const handoff = new TerrainHandoff(), layer = new DistantVoxelLayer(handoff.texture);
  try {
    layer.install(source()); layer.setFixedCellSizeForBenchmark(1); tick(layer, 256);
    assert.equal(layer.group.userData.voxelLodStats.faces, 128);
    assert.equal(layer.getFixedCellSizeForBenchmark(), 1);
    assert.throws(() => layer.setFixedCellSizeForBenchmark(3), /Invalid/);
    layer.setFixedCellSizeForBenchmark(undefined); tick(layer, 256, 10);
    assert.ok(layer.group.userData.voxelLodStats.faces < 128);
    layer.setFixedCellSizeForBenchmark(1);
    assert.throws(() => tick(layer, 256, 10), /exceeds face budget/);
  } finally { layer.dispose(); handoff.texture.dispose(); }
});

test('scheduled batch maintenance preserves publication, fades, cleanup, projection and eviction', t => {
  let now = 10000; t.mock.method(performance, 'now', () => now);
  const masks = [new TerrainHandoff(), new TerrainHandoff()];
  const layers = masks.map(mask => new DistantVoxelLayer(mask.texture));
  layers[0].setIdleMaintenanceEnabled(false);
  layers[1].setIdleMaintenanceEnabled(true);
  const step = () => {
    for (const layer of layers) tick(layer);
    assert.deepEqual(layers[1].group.userData.voxelLodStats, layers[0].group.userData.voxelLodStats);
    assert.equal(layers[1].hasPendingTransitions, layers[0].hasPendingTransitions);
    for (const key of ['residentFaces', 'visibleFaces', 'drawnFaces', 'coveredFaces'] as const)
      assert.equal(layers[1].group.userData.voxelArenaStats[key], layers[0].group.userData.voxelArenaStats[key], key);
  };
  try {
    for (const layer of layers) { layer.setMergedBuffersEnabled(true); layer.install(source()); }
    for (let i = 0; i < 8; i++) step();
    now += 6000; for (let i = 0; i < 4; i++) step();
    let visits = 0;
    for (const zone of (layers[1] as any).zones.values()) for (const batch of zone.batches.values()) {
      const advance = batch.advance.bind(batch); batch.advance = (time: number) => { visits++; return advance(time); };
    }
    for (let i = 0; i < 20; i++) step();
    assert.equal(visits, 0, 'settled arena batches require no repeated traversal');
    for (const mask of masks) {
      mask.data.fill(255); mask.texture.userData.voxelVisibilityVersion++;
    }
    step();
    assert.equal(layers[1].group.userData.voxelArenaStats.visibleFaces, 0, 'near ownership hides settled far batches');
    for (const layer of layers) layer.setDrawOptimizationsEnabled(false);
    step();
    assert.ok(layers[1].group.userData.voxelArenaStats.visibleFaces > 0, 'reference culling switch restores hidden sources');
    for (const mask of masks) {
      mask.data.fill(0); mask.texture.userData.voxelVisibilityVersion++;
    }
    for (const layer of layers) layer.setDrawOptimizationsEnabled(true);
    step();
    for (const layer of layers) layer.install(source(2, 230, 256));
    step(); now += 500; step(); now += 6000; step();
    assert.ok(visits > 0, 'replacement, fade and deferred cleanup resume maintenance');
    for (const mode of ['flat', 'torus'] as const) {
      setWorldProjection(mode); step(); now += 500; step();
    }
    for (const layer of layers) layer.setMergedBuffersEnabled(false);
    for (const layer of layers) tick(layer);
    for (const layer of layers) layer.setMergedBuffersEnabled(true);
    step();
    for (const layer of layers) layer.removeZone(16, 2);
    step();
    assert.equal(layers[1].hasPendingWork, false);
  } finally { for (const layer of layers) layer.dispose(); for (const mask of masks) mask.texture.dispose(); setWorldProjection('torus'); }
});
