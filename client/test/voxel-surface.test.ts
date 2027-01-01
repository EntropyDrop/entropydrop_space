import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { parseSurfaceZoneSnapshot, MAX_SURFACE_ZONE_BYTES } from '../src/bootstrap/SpaceSurfaceSnapshot.ts';
import { assembleSurfaceBytes, parseStreamingSurfaceZone } from '../src/bootstrap/SurfaceSnapshotCodec.ts';
import { verifyAndParseSurfaceZoneOffThread } from '../src/bootstrap/SurfaceSnapshotWorkerClient.ts';
import { readResponseChunks, sha256Hex } from '../src/bootstrap/NetworkSafety.ts';
import { encodeVoxelLevels } from '@entropydrop/space-engine/worldgen/VoxelSurfaceGenerator.ts';
import { DistantSurfaceLayer } from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';
import { DistantVoxelLayer } from '@entropydrop/space-engine/render/DistantVoxelLayer.ts';
import { TerrainHandoff, TERRAIN_FADE_MS } from '@entropydrop/space-engine/render/TerrainHandoff.ts';
import { bendPoint, computeBentBoundsSphere, getWorldProjection, setWorldProjection, setTorusViewCorrection } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { voxelFarDetailWeight, voxelSubdivisionWorldArea } from '@entropydrop/space-engine/render/SurfaceSubdivision.ts';

function fixture() {
  // At 8m source resolution, a floating bottom face at y=64 and its upper face
  // at 72 survive alongside a coarser, independently closed 3D mip ladder.
  const levels = [8,16,32,64].map(cellSize => {
    const faces = new Uint8Array(32), view = new DataView(faces.buffer);
    for (let i = 0; i < 2; i++) {
      const at = i*16;
      view.setUint16(at + 2, (64 + i*cellSize)*8, true);
      view.setUint16(at + 6, cellSize*8, true); view.setUint16(at + 8, cellSize*8, true);
      faces[at+10] = 2+i; faces[at+11] = 1; faces.set([128,192,255], at+12);
    }
    return { cellSize, faces };
  });
  const trailer = encodeVoxelLevels(levels), records = 64*64;
  const bytes = new Uint8Array(36+records*8+trailer.length), view = new DataView(bytes.buffer);
  bytes.set([69,68,83,90,7,8,32,8]);
  view.setUint16(8,16,true); view.setUint16(10,2,true); view.setInt32(12,42,true); view.setUint32(16,3,true);
  view.setUint32(28,records,true);
  view.setUint16(32,72*8,true); view.setUint16(34,64*8,true);
  bytes.set(trailer, 36+records*8);
  return bytes;
}

test('streamed terrain retains its byte limit, chunk order, digest and exact length', async () => {
  const bytes = fixture(), digest = await sha256Hex(bytes);
  const pieces = [bytes.subarray(0, 7), bytes.subarray(7, 4099), bytes.subarray(4099)];
  const response = () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of pieces) controller.enqueue(chunk); controller.close(); },
  }));
  const progress: number[] = [];
  const input = await readResponseChunks(response(), bytes.length, n => progress.push(n));
  assert.deepEqual(progress, [0, 7, 4099, bytes.length]);
  assert.equal(input[0], pieces[0], 'the reader leaves assembly to the snapshot worker');
  assert.equal(assembleSurfaceBytes([bytes], bytes.length), bytes);
  assert.equal(assembleSurfaceBytes(input, MAX_SURFACE_ZONE_BYTES + 1), undefined);
  await assert.rejects(readResponseChunks(response(), bytes.length - 1), /safety limit/);
  const valid = await verifyAndParseSurfaceZoneOffThread(input, digest, bytes.length, true);
  assert.deepEqual(valid.rawBytes, bytes);
  assert.equal(valid.zone?.zoneX, 16);
  assert.equal((await verifyAndParseSurfaceZoneOffThread(input, digest, bytes.length - 1, true)).checksumMismatch, true);
  assert.equal((await verifyAndParseSurfaceZoneOffThread(input.reverse(), digest, bytes.length, true)).checksumMismatch, true);
  assert.equal(bytes.byteLength, progress[3], 'source views retain their backing store');
});

test('Ultra requests the matching finer source while stationary and releases heightfield grids', () => {
  const layer = new DistantSurfaceLayer(), zone = parseSurfaceZoneSnapshot(fixture());
  layer.setSettings({ subdivisionSizePx2: 48 });
  const camera = new THREE.PerspectiveCamera(75, 1.6, .1, 10000);
  const bounds = computeBentBoundsSphere({ minX: 8192, maxX: 8704, minY: 0, maxY: 72, minZ: 1024, maxZ: 1536 });
  const focal = camera.projectionMatrix.elements[5] * 360;
  camera.position.copy(bounds.center);
  camera.position.x += bounds.radius + Math.sqrt(voxelSubdivisionWorldArea(16, 72, 0) / 48) * focal * 1.1;
  camera.lookAt(bounds.center); camera.updateMatrixWorld();
  try {
    layer.installZone(zone);
    const stored = (layer as any).zones.get('16,2');
    assert.deepEqual([stored.low, stored.high, stored.mips.size], [0, 72, 0]);
    const retained = (layer.voxels as any).zones.get('16,2').snapshot;
    assert.equal(retained.voxelMips, zone.voxelMips);
    assert.equal(retained.heightsMicro, undefined);
    assert.equal(retained.colors, undefined);
    const demand = (far: boolean) => {
      layer.updateView(camera, 720, far);
      return layer.getZoneDemand(16, 2).sampleSize;
    };
    assert.equal(demand(false), 16);
    assert.equal(demand(true), 4, 'Ultra can now request two finer levels for the occupied brick');
    assert.equal(layer.getZoneDemand(16, 2).baseSampleSize, 16, 'a second poll keeps the same optional upgrade');
    camera.rotateY(Math.PI); camera.updateMatrixWorld();
    assert.equal(demand(true), 4, 'a turn cannot lower the requested resolution');
    assert.equal(layer.getZoneDemand(16, 2), layer.getZoneDemand(16, 2), 'stationary polls reuse the same demand');
    layer.setSettings({ dataBudgetMiB: 128 });
    const limited = layer.getZoneDemand(16, 2);
    assert.equal(limited.baseSampleSize, 16, 'the memory limit leaves the ordinary view intact');
    assert.ok(limited.sampleSize > 4, 'a smaller budget scales down the extra reach at the same camera position');
    layer.setSettings({ dataBudgetMiB: 512 });
    assert.equal(layer.getZoneDemand(16, 2).sampleSize, 4);
    layer.setSettings({ renderDistanceChunks: 32 });
    assert.equal(layer.getZoneDemand(16, 2).sampleSize, 64, 'a settings change invalidates a stationary query');
    layer.setSettings({ renderDistanceChunks: 2048 });
    assert.equal(layer.getZoneDemand(16, 2).sampleSize, 4);
    assert.equal(demand(false), 16);
    camera.position.x += 2350;
    camera.updateMatrixWorld();
    assert.equal(demand(true), 8, 'the next band still requests the intermediate source');
    layer.voxels.setFixedCellSizeForBenchmark(32);
    assert.equal(demand(true), 32);
  } finally {
    layer.removeZone(16, 2);
    layer.setEnabled(false);
  }
});

test('optional detail follows the occupied brick across wrapped flat views, not the whole zone sphere', t => {
  const projection = getWorldProjection();
  setWorldProjection('flat');
  const layer = new DistantSurfaceLayer();
  t.after(() => {
    layer.removeZone(16, 2);
    layer.setEnabled(false);
    setTorusViewCorrection(null);
    setWorldProjection(projection);
  });
  layer.setSettings({ subdivisionSizePx2: 48, renderDistanceChunks: 2048 });
  const camera = new THREE.PerspectiveCamera(75, 1.6, .1, 10000);
  const reach = Math.sqrt(voxelSubdivisionWorldArea(8, 72, 64) * voxelFarDetailWeight(8) / 48)
    * camera.projectionMatrix.elements[5] * 360;
  camera.position.set(8192 + 32 - reach, 96, 1024 + 32);
  const demand = () => {
    setTorusViewCorrection(camera.position, true);
    camera.updateMatrixWorld();
    layer.updateView(camera, 720, true);
    return layer.getZoneDemand(16, 2);
  };
  const zone = parseSurfaceZoneSnapshot(fixture());
  layer.installZone(zone);
  const near = demand();
  assert.equal(near.sampleSize, 4);
  assert.ok(near.baseSampleSize! >= 8);
  camera.position.x += 16384;
  assert.equal(demand().sampleSize, near.sampleSize);
  layer.removeZone(16, 2);
  const shifted = parseSurfaceZoneSnapshot(fixture());
  for (const a of [shifted.heightsMicro, shifted.minHeightsMicro!]) {
    a[56 * 64] = a[0];
    a[0] = 0;
  }
  for (const mip of shifted.voxelMips!) {
    const data = new DataView(mip.faces.buffer, mip.faces.byteOffset);
    for (let at = 0; at < mip.faces.length; at += 16) data.setUint16(at, 448 * 8, true);
  }
  shifted.voxelSummary = undefined;
  layer.installZone(shifted);
  const far = demand();
  assert.equal(far.sampleSize, 8);
  assert.equal(far.baseSampleSize, near.baseSampleSize);
});

test('only continuous low-relief ground reduces speculative Ultra source requests', t => {
  const projection = getWorldProjection();
  setWorldProjection('flat');
  const layer = new DistantSurfaceLayer();
  t.after(() => {
    layer.removeZone(16, 2);
    layer.setEnabled(false);
    setTorusViewCorrection(null);
    setWorldProjection(projection);
  });
  layer.setSettings({ subdivisionSizePx2: 48, renderDistanceChunks: 2048 });
  const camera = new THREE.PerspectiveCamera(75, 1.6, .1, 10000);
  camera.position.set(8192 - 2000, 32, 1024 + 32);
  setTorusViewCorrection(camera.position, true);
  camera.updateMatrixWorld();
  layer.updateView(camera, 720, true);
  // Isolate source selection. Change one column in an 8 x 8 overview.
  layer.voxels.install = () => {};
  const demand = (top: number, bottom: number) => {
    const heightsMicro = new Uint16Array(64).fill(20 * 8), minHeightsMicro = new Uint16Array(64);
    heightsMicro[63] = top * 8;
    minHeightsMicro[63] = bottom * 8;
    layer.removeZone(16, 2);
    layer.installZone({ ...parseSurfaceZoneSnapshot(fixture()), voxelSummary: undefined,
      sampleSize: 64, samplesPerChunkAxis: .25, heightsMicro, minHeightsMicro,
      colors: new Uint8Array(64 * 3), colorErrors: undefined });
    return layer.getZoneDemand(16, 2);
  };
  const plain = demand(22, 0);
  assert.equal(plain.sampleSize, 8);
  for (const broken of [demand(38, 0), demand(0, 0), demand(22, 12)]) {
    assert.equal(broken.sampleSize, 4);
    assert.equal(broken.baseSampleSize, plain.baseSampleSize);
  }
});

test('raising the geometry budget restores a 1 px^2 target without moving or turning the camera', t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const layer = new DistantVoxelLayer(new TerrainHandoff().texture);
  const snapshot = parseSurfaceZoneSnapshot(fixture());
  snapshot.sampleSize = 1;
  snapshot.voxelMips = [1,2,4,8,16,32,64].map(cellSize => {
    const count = cellSize === 1 ? 8 : 1;
    const faces = new Uint8Array(count * 16), view = new DataView(faces.buffer);
    for (let i = 0; i < count; i++) {
      view.setUint16(i * 16, i * 8, true);
      view.setUint16(i * 16 + 2, 64 * 8, true);
      view.setUint16(i * 16 + 6, cellSize * 8, true);
      view.setUint16(i * 16 + 8, cellSize * 8, true);
      faces[i * 16 + 10] = 3;
    }
    return { cellSize, faces };
  });
  layer.install(snapshot);
  const camera = bendPoint(8200, 200, 1032), frustum = new THREE.Frustum();
  // Small budgets exercise real selection/publication without allocating
  // hundreds of MiB just to reproduce whole-world memory pressure.
  layer.updateView(frustum, camera, 100, 1, 32768, 2);
  assert.ok(layer.group.userData.voxelLodStats.effectiveAreaPx2 > 1);
  assert.equal(layer.group.userData.voxelLodStats.faces, 1);
  layer.updateView(frustum, camera, 100, 1, 32768, 16);
  assert.equal(layer.group.userData.voxelLodStats.effectiveAreaPx2, 1);
  assert.equal(layer.group.userData.voxelLodStats.faces, 8);
  now = 1000;
  layer.updateView(frustum, camera, 100, 1, 32768, 16);
  assert.ok(layer.group.children.some(object =>
    (object as THREE.Mesh<THREE.InstancedBufferGeometry>).geometry.instanceCount === 8),
  'the finer faces must reach a render batch, not just the diagnostics');
  layer.updateView(frustum, camera, 100, 1, 32768, 2);
  assert.equal(layer.group.userData.voxelLodStats.faces, 1);
  assert.ok(layer.group.userData.voxelLodStats.effectiveAreaPx2 > 1);
  layer.removeZone(16, 2);
});

test('detail status distinguishes source resolution from geometry budget pressure', () => {
  const layer = new DistantSurfaceLayer();
  layer.setSettings({ subdivisionSizePx2: 1, geometryBudgetMiB: 512 });
  layer.installZone(parseSurfaceZoneSnapshot(fixture()));
  const camera = new THREE.PerspectiveCamera(75,1.6,.1,10000);
  camera.position.copy(bendPoint(8192,100,1024));
  camera.lookAt(bendPoint(8192,64,1040)); camera.updateMatrixWorld();
  layer.updateView(camera,720);
  assert.equal(layer.getZoneDemand(16,2).sampleSize, 1);
  assert.equal(layer.getDetailStatus().sourceLimitedZones, 1);
  assert.equal(layer.getDetailStatus().geometryLimited, false);
  assert.equal(layer.getDetailStatus().effectiveAreaPx2, 1);
  // Resident pages include packed records, quad indices, remap blocks and slack.
  assert.equal(layer.voxels.group.userData.voxelLodStats.budget, Math.floor(512 * 1024 * 1024 / 48));
  layer.removeZone(16,2);
  assert.equal(layer.getDetailStatus().sourceLimitedZones, 0);
  layer.setEnabled(false);
});

test('v7 decodes a complete 3D mip ladder and rejects malformed faces', () => {
  const bytes = fixture(), snapshot = parseSurfaceZoneSnapshot(bytes);
  assert.deepEqual(snapshot.voxelMips?.map(level => level.cellSize), [8,16,32,64]);
  assert.equal(snapshot.voxelMips![0].faces[11], 1);
  const emissionAt = 36 + 64 * 64 * 8 + 8 + 8 + 11;
  const graded = bytes.slice();
  for (const id of [0, 102, 151, 201, 202, 209, 212]) {
    graded[emissionAt] = id;
    assert.equal(parseSurfaceZoneSnapshot(graded).voxelMips![0].faces[11], id);
  }
  for (const id of [2, 101, 213, 255]) {
    graded[emissionAt] = id;
    assert.throws(() => parseSurfaceZoneSnapshot(graded), /face emission/);
  }
  const truncated = bytes.slice(0,-1);
  assert.throws(() => parseSurfaceZoneSnapshot(truncated), /Truncated/);
  const corrupt = bytes.slice(); corrupt[36+64*64*8+8+8+10] = 6;
  assert.throws(() => parseSurfaceZoneSnapshot(corrupt), /face bounds/);
  const noLadder = bytes.slice(0,36+64*64*8);
  assert.throws(() => parseSurfaceZoneSnapshot(noLadder), /volumetric/);
});

test('local voxel sources retain validated immutable level ranges for fresh bakes and disk reads', async () => {
  const bytes = fixture(), expected = parseSurfaceZoneSnapshot(bytes);
  const padded = new Uint8Array(bytes.length + 11);
  padded.set(bytes, 7);
  const { zone: fromDisk } = await parseStreamingSurfaceZone(padded.subarray(7, 7 + bytes.length));
  const original = new Blob([bytes]);
  const { zone: fresh, source } = await parseStreamingSurfaceZone(original);
  assert.equal(source, original);
  padded.fill(0);
  for (const zone of [fresh, fromDisk]) {
    assert.equal(zone.voxelMips, undefined);
    assert.deepEqual(zone.heightsMicro, expected.heightsMicro);
    const levels = await Promise.all(zone.voxelBlobMips!.map(async mip => ({
      cellSize: mip.cellSize, faces: new Uint8Array(await mip.faces.arrayBuffer()),
    })));
    assert.deepEqual(levels, expected.voxelMips);
  }
  const corrupt = bytes.slice();
  corrupt[36 + 64 * 64 * 8 + 8 + 8 + 10] = 6;
  await assert.rejects(parseStreamingSurfaceZone(new Blob([corrupt])), /face bounds/);
  await assert.rejects(parseStreamingSurfaceZone(bytes.slice(0, -1)), /Truncated/);
});

function denseFixture(count: number) {
  const small = fixture(), header = 36 + 64 * 64 * 8 + 8;
  const facesAt = header + 8, oldEnd = facesAt + 32, faceBytes = count * 16;
  const large = new Uint8Array(small.length + faceBytes - 32);
  large.set(small.subarray(0, facesAt));
  new DataView(large.buffer).setUint32(header + 4, count, true);
  for (let i = 0; i < count; i++) large.set(small.subarray(facesAt, facesAt + 16), facesAt + i * 16);
  large.set(small.subarray(oldEnd), facesAt + faceBytes);
  return { small, large, faceBytes };
}

test('dense voxel snapshots above 32 MiB decode without removing the size bound', () => {
  const { small, large, faceBytes } = denseFixture(2_100_000);
  assert.ok(large.length > 32 * 1024 * 1024);
  assert.equal(parseSurfaceZoneSnapshot(large).voxelMips![0].faces.length, faceBytes);
  const oversized = new Uint8Array(MAX_SURFACE_ZONE_BYTES + 1);
  oversized.set(small);
  assert.throws(() => parseSurfaceZoneSnapshot(oversized), /Invalid Space surface-zone snapshot/);
});

test('volumetric zones never emit legacy pillars, preserve underside and hand off to detail', async () => {
  const layer = new DistantSurfaceLayer();
  layer.installZone(parseSurfaceZoneSnapshot(fixture()));
  const camera = new THREE.PerspectiveCamera(75,1.6,.1,10000);
  camera.position.copy(bendPoint(8192,100,1024));
  camera.lookAt(bendPoint(8192,64,1040)); camera.updateMatrixWorld();
  layer.updateView(camera,720);
  await layer.finalizeConnections();
  assert.equal(layer.mesh.geometry.instanceCount, 0);
  assert.equal(layer.sideMesh.geometry.instanceCount, 0);
  const directions: number[] = [];
  layer.voxels.group.traverse(object => {
    const geometry = (object as THREE.Mesh).geometry;
    const attribute = geometry?.getAttribute('voxelDirection');
    if (attribute) for (let i = 0; i < (geometry as THREE.InstancedBufferGeometry).instanceCount; i++) directions.push(attribute.getX(i));
  });
  assert.ok(directions.includes(2) && directions.includes(3));
  const face = layer.voxels.group.children.find(object =>
    (object as THREE.Mesh<THREE.InstancedBufferGeometry>).geometry.instanceCount > 0) as THREE.Mesh;
  assert.ok(face.geometry.getAttribute('voxelOffset').array instanceof Float32Array);
  assert.ok(face.geometry.getAttribute('voxelSpan').array instanceof Float32Array);
  assert.deepEqual(Array.from(face.geometry.getAttribute('color').array.slice(0, 3)), [128,192,255],
    'emissive distant faces retain the same sRGB tint as near geometry');
  assert.equal(face.geometry.getAttribute('voxelOffset').getY(0), 64 * 8,
    'packed coordinates retain exact eighth-metre units');
  const material = face.material as import('three/webgpu').MeshStandardNodeMaterial;
  assert.equal(material.isMeshStandardNodeMaterial,true);
  assert.ok(material.positionNode?.isNode, 'packed positions feed the world deformation node');
  assert.ok(material.outputNode?.isNode, 'emission overrides fogged lighting in the HDR output');
  // Fitting the 64 m overview to the occupied bounds yields exactly the
  // same two faces as the 8 m source. There is no LOD fade to wait for.
  assert.equal(layer.voxels.hasPendingTransitions, false);
  assert.equal(material.maskNode, null, 'identical fitted faces use the opaque path');
  assert.equal(face.geometry.getAttribute('color').itemSize,4,'RGBA padding satisfies WebGPU alignment');
  layer.handoff.setReady(512, 64, true, true, 0);
  layer.handoff.advance(TERRAIN_FADE_MS / 2);
  layer.updateView(camera, 720, false, true);
  assert.equal(layer.handoff.data[(64 * 1024 + 512) * 2], 128);
  const fading = face.material as import('three/webgpu').MeshStandardNodeMaterial;
  assert.ok(fading.maskNode?.isNode, 'coverage and transitions remain active during handoff');
  layer.setDetailChunkReady(512,64,true,true);
  assert.equal(layer.handoff.data[(64*1024+512)*2],255);
  layer.setDetailChunkReady(512,64,false,true);
  assert.equal(layer.handoff.data[(64*1024+512)*2],0);
  const objects = layer.voxels.group.children.length;
  camera.lookAt(bendPoint(8180,80,1010)); camera.updateMatrixWorld();
  layer.updateView(camera,720);
  assert.equal(layer.voxels.group.children.length,objects,'rotation does not rebuild geometry');
  layer.removeZone(16,2);
  assert.equal(layer.voxels.group.children.length,0);
  layer.setEnabled(false);
});

test('the surface worker commits compressed offline rows without sending the payload back to the renderer', async t => {
  const { IDBFactory } = await import('fake-indexeddb');
  const { createSurfaceCacheStore } = await import('../src/bootstrap/SurfaceCacheStore.ts');
  const { decodeSurfaceCacheRecord } = await import('../src/bootstrap/SurfaceSnapshotCodec.ts');
  const oldSelf = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const oldStorage = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  t.after(() => {
    if (oldSelf) Object.defineProperty(globalThis, 'self', oldSelf);
    else Reflect.deleteProperty(globalThis, 'self');
    if (oldStorage) Object.defineProperty(globalThis, 'indexedDB', oldStorage);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  type Response = {
    ok: boolean; stored?: boolean; row?: unknown;
    checksumMismatch?: boolean; rawBytes?: Uint8Array; cacheBlob?: Blob;
    zone?: Awaited<ReturnType<typeof parseStreamingSurfaceZone>>['zone'];
  };
  const messages: Response[] = [];
  const port = {
    onmessage: undefined as ((event: { data: unknown }) => Promise<void>) | undefined,
    postMessage(message: Response, options: StructuredSerializeOptions = {}) {
      messages.push(structuredClone(message, options));
    },
  };
  Object.defineProperty(globalThis, 'self', { value: port, configurable: true });
  Object.defineProperty(globalThis, 'indexedDB', { value: new IDBFactory(), configurable: true });
  await import('../src/bootstrap/SurfaceSnapshotWorker.ts');
  const bytes = fixture(), digest = await sha256Hex(bytes);
  const send = async (data: Record<string, unknown>) => {
    await port.onmessage!({ data: { id: 1, namespace: 'offline', digest, ...data } });
    const message = messages.shift()!;
    assert.equal(message.ok, true);
    return message;
  };
  const written = await send({ op: 'encodeCache', bytes: new Blob([bytes]), budget: 16 * 1024 * 1024 });
  assert.equal(written.stored, true);
  assert.equal(written.row, undefined);
  const stored = await createSurfaceCacheStore('offline').read(digest);
  assert.ok(stored);
  assert.equal(stored.codec, 'gzip');
  assert.deepEqual(await decodeSurfaceCacheRecord(stored), bytes);
  assert.equal(await createSurfaceCacheStore('online').read(digest), undefined);
  const read = { op: 'readLocal', expectedLength: bytes.length };
  assert.equal((await send({ ...read, namespace: 'online' })).zone, undefined);
  assert.equal((await send({ ...read, expectedLength: bytes.length - 1 })).zone, undefined);
  const zone = (await send(read)).zone!;
  const original = parseSurfaceZoneSnapshot(bytes);
  assert.ok(zone.voxelSummary);
  assert.equal(zone.voxelMips, undefined);
  assert.equal(zone.voxelBlobMips?.length, original.voxelMips?.length);
  for (const [i, mip] of zone.voxelBlobMips!.entries()) {
    assert.deepEqual(new Uint8Array(await mip.faces.arrayBuffer()), original.voxelMips![i].faces);
  }

  const { large } = denseFixture(8192);
  const verify = { op: 'verifyAndParse', expectedLength: large.length, bytes: large, keepRawBytes: true,
    streamVoxelBlobs: true, expectedDigest: await sha256Hex(large) };
  const corrupt = await send({ ...verify, expectedDigest: digest });
  assert.ok(corrupt.checksumMismatch && !corrupt.zone && !corrupt.cacheBlob);
  const streamed = await send(verify);
  assert.ok(streamed.zone?.voxelBlobMips && streamed.zone.voxelSummary);
  assert.equal(streamed.rawBytes, undefined);
  assert.deepEqual(new Uint8Array(await streamed.cacheBlob!.arrayBuffer()), large);
  const cached = await send({ ...verify, keepRawBytes: false });
  assert.ok(cached.zone?.voxelBlobMips && !cached.rawBytes && !cached.cacheBlob);
  const normal = await send({ ...verify, bytes: large.slice(), streamVoxelBlobs: false });
  assert.ok(normal.zone?.voxelMips && !normal.zone.voxelBlobMips && !normal.cacheBlob);
  assert.deepEqual(normal.rawBytes, large);
});
