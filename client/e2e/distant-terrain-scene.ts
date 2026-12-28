import * as THREE from 'three/webgpu';
import { DistantVoxelLayer } from '@entropydrop/space-engine/render/DistantVoxelLayer.ts';
import { TerrainHandoff } from '@entropydrop/space-engine/render/TerrainHandoff.ts';
import { summarizeVoxelZone } from '@entropydrop/space-engine/render/VoxelBrickBounds.ts';
import { applyCameraBend, setTorusViewCorrection } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { encodeVoxelLevels, meshVoxelBrick } from '@entropydrop/space-engine/worldgen/VoxelSurfaceGenerator.ts';
import { parseLocalSurfaceZone, verifyAndParseSurfaceZoneOffThread } from '../src/bootstrap/SurfaceSnapshotWorkerClient.ts';
import { readResponseChunks } from '../src/bootstrap/NetworkSafety.ts';
import { SpaceRenderer } from '../src/engine/render/SpaceRenderer.ts';

export async function decodeDistantProbe() {
  const records = 256 * 256;
  const levels = [2, 4, 8, 16, 32, 64].map(cellSize => ({ cellSize, faces: new Uint8Array(0) }));
  const bytes = encodeVoxelLevels(levels, 36 + records * 8), data = new DataView(bytes.buffer);
  bytes.set([69, 68, 83, 90, 7, 2, 32, 8]);
  data.setUint32(16, 3, true);
  data.setUint32(28, records, true);
  data.setUint16(32, 88, true);
  data.setUint16(34, 64, true);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    b => b.toString(16).padStart(2, '0')).join('');
  const local = await parseLocalSurfaceZone(bytes);
  const online = await verifyAndParseSurfaceZoneOffThread(bytes.slice(), digest, bytes.length, true);
  const chunks = [bytes.slice(0, 7), bytes.subarray(7, 4099), bytes.slice(4099)];
  const body = new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); },
  });
  const parts = await readResponseChunks(new Response(body), bytes.length);
  const streamed = await verifyAndParseSurfaceZoneOffThread(parts, digest, bytes.length, true);
  const mismatch = await verifyAndParseSurfaceZoneOffThread(bytes.slice(), '0'.repeat(64), bytes.length, false);
  const corrupt = bytes.slice();
  new DataView(corrupt.buffer).setUint16(34, 89, true);
  let rejected = false;
  try { await parseLocalSurfaceZone(corrupt); } catch { rejected = true; }
  return {
    cachedInputIntact: bytes.length === 36 + records * 8 + 56 && bytes[32] === 88,
    rawReturned: online.rawBytes?.length === bytes.length && online.rawBytes[32] === 88,
    transferred: !chunks[0].byteLength && chunks[1].byteLength === 4092 && !chunks[2].byteLength,
    exactStream: streamed.rawBytes?.length === bytes.length && streamed.rawBytes.every((v, i) => v === bytes[i]),
    mismatch: mismatch.checksumMismatch && !mismatch.zone,
    rejected,
    summaries: [local, online.zone, streamed.zone].map(zone => Array.from(zone?.voxelSummary?.bounds?.subarray(0, 6) ?? [])),
  };
}

// Small closed meshes on both sides of each wrap, with different colours,
// directions and short final blocks. Keep the same source through every turn.
function district(zoneX: number, zoneZ: number) {
  const records: number[] = [];
  const heightsMicro = new Uint16Array(4096), minHeightsMicro = new Uint16Array(4096);
  for (let bx = 0; bx < 8; bx++) for (let bz = 0; bz < 8; bz++) {
    const data = new Uint32Array(8 ** 3);
    for (let i = 0; i < 5; i++) {
      const height = (i + bx + bz + zoneX) % 6 + 1;
      const at = (bx * 8 + i + 1) * 64 + bz * 8 + (i * 3 + bz) % 8;
      heightsMicro[at] = 64 * 8 + height * 64 - 16;
      minHeightsMicro[at] = 64 * 8 + 8;
      for (let y = 0; y < height; y++)
        data[(i + 1) + y * 8 + ((i * 3 + bz) % 8) * 64] = 0x80000000 | ((bx + 1) * 26 << 16) | (height * 36 << 8) | 128;
    }
    meshVoxelBrick(data, 8, 8, [bx * 64, 64, bz * 64], (x, y, z, u, v, dir, value) => {
      for (const n of [x, y, z, u, v]) records.push(n * 8 & 255, n >> 5);
      records.push(dir, 0, value >> 16 & 255, value >> 8 & 255, value & 255, 0);
    });
  }
  return { zoneX, zoneZ, seed: 42, terrainGeneratorVersion: 3, sourceTerrainRevision: 1,
    zoneSizeChunks: 32, samplesPerChunkAxis: 2, sampleSize: 8, heightsMicro, minHeightsMicro,
    colors: new Uint8Array(4096 * 3), voxelMips: [{ cellSize: 8, faces: Uint8Array.from(records) }] };
}

function comparePixels(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) throw Error('Inconsistent readback dimensions.');
  let changed = 0, colored = 0, maxDelta = 0;
  for (let i = 0; i < a.length; i += 4) {
    if (a[i] || a[i + 1] || a[i + 2]) colored++;
    const delta = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]),
      Math.abs(a[i + 2] - b[i + 2]), Math.abs(a[i + 3] - b[i + 3]));
    if (delta) changed++;
    maxDelta = Math.max(maxDelta, delta);
  }
  return { colored, changed, maxDelta };
}

export async function renderDistantProbe() {
  const width = 320, height = 192;
  const renderer = new SpaceRenderer({ antialias: false });
  await renderer.initialize();
  renderer.setSize(width, height);
  const device = (renderer.backend as any).device as GPUDevice;
  device.pushErrorScope('validation');
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(75, width / height, .1, 10000);
  camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  const target = new THREE.RenderTarget(width, height);
  const handoff = new TerrainHandoff(), frustum = new THREE.Frustum();
  const reference = new DistantVoxelLayer(handoff.texture, { synchronous: true });
  const merged = new DistantVoxelLayer(handoff.texture);
  merged.setMergedBuffersEnabled(true);
  merged.setCommandCachingEnabled(renderer.terrainCommandCaching);
  merged.setDrawOptimizationsEnabled(true);
  reference.setDrawOptimizationsEnabled(true, false);
  scene.add(merged.group, reference.group, new THREE.AmbientLight(0xffffff, 2));
  const update = () => {
    for (const layer of [merged, reference]) {
      layer.updateView(frustum, camera.position, 360, 48, 32768, 500000, true);
      if (layer.preparationError) throw Error(layer.preparationError);
    }
  };
  const draw = async (layer: DistantVoxelLayer) => {
    merged.group.visible = layer === merged;
    reference.group.visible = layer === reference;
    const frame = (renderer as any)._nodes.nodeFrame;
    frame.update();
    Object.assign(renderer.info, { frame: frame.frameId });
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    return renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height);
  };
  try {
    for (const x of [31, 0]) for (const z of [3, 0]) {
      const snapshot = district(x, z);
      const { bounds } = summarizeVoxelZone(snapshot);
      merged.install(snapshot, bounds);
      reference.install(snapshot, bounds);
    }
    const samples = [];
    for (const [x, y, z, yaw] of [[16383, 104, 7, 0], [16383, 104, 7, 1.1], [6, 122, 2044, 2.9], [6, 122, 2044, 4.7]]) {
      camera.position.set(x, y, z);
      camera.rotation.set(-.24, yaw, 0, 'YXZ');
      setTorusViewCorrection(camera.position);
      applyCameraBend(camera);
      frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix,
        camera.matrixWorldInverse), camera.coordinateSystem);
      if (samples.length === 1) handoff.setReady(1021, 127, true, false);
      update();
      while (merged.hasPendingWork || merged.hasPendingTransitions || reference.hasPendingWork || reference.hasPendingTransitions) {
        await new Promise(requestAnimationFrame);
        update();
      }
      for (let i = 0; i < 7; i++) update();
      const a = await draw(reference), b = await draw(merged);
      const { residentFaces, drawnFaces } = merged.group.userData.voxelArenaStats;
      samples.push({ ...comparePixels(a, b), residentFaces, drawnFaces });
    }
    // Publish a visibly different generation at a fixed time. Sample the
    // same three instants using packed runs, then their restored attributes.
    // A stale per-run uniform on bundle replay would freeze the first image.
    const start = performance.now() + 1000;
    let clock = start;
    const original = Object.getOwnPropertyDescriptor(performance, 'now');
    Object.defineProperty(performance, 'now', { configurable: true, value: () => clock });
    try {
      for (const x of [31, 0]) for (const z of [3, 0]) {
        const snapshot = district(x, z);
        snapshot.sourceTerrainRevision++;
        const faces = snapshot.voxelMips[0].faces;
        for (let i = 12; i < faces.length; i += 16) {
          faces[i] = 255 - faces[i]; faces[i + 1] = 255 - faces[i + 1]; faces[i + 2] = 20;
        }
        merged.install(snapshot, summarizeVoxelZone(snapshot).bounds);
      }
      do { await new Promise(requestAnimationFrame); update(); } while (merged.hasPendingWork);
      if (!merged.hasPendingTransitions) throw Error('Expected two live terrain generations.');
      const phases = [25, 100, 175];
      const capture = async () => {
        const frames = [];
        for (const ms of phases) {
          clock = start + ms;
          update();
          if (merged.getMergedBuffersEnabled()) {
            const fading = merged.group.children.filter(m => m.visible && m.userData.voxelArena && m.userData.terrainCoverage);
            if (!fading.some(m => m.userData.terrainCoverage.x > 0) || !fading.some(m => m.userData.terrainCoverage.y < 1))
              throw Error('Both generations must remain packed during the fade.');
            if (merged.group.userData.voxelArenaStats.copyFaces) throw Error('Fade unexpectedly copied geometry.');
          }
          frames.push(await draw(merged));
        }
        return frames;
      };
      const packed = await capture();
      if (packed[0].every((v, i) => v === packed[2][i])) throw Error('The fade did not advance.');
      const { residentFaces, drawnFaces } = merged.group.userData.voxelArenaStats;
      merged.setMergedBuffersEnabled(false);
      const restored = await capture();
      for (let frame = 0; frame < phases.length; frame++) {
        samples.push({ ...comparePixels(packed[frame], restored[frame]), residentFaces, drawnFaces });
      }
    } finally {
      if (original) Object.defineProperty(performance, 'now', original);
      else Reflect.deleteProperty(performance, 'now');
    }
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    return samples;
  } finally {
    merged.dispose(); reference.dispose(); handoff.texture.dispose();
    target.dispose(); renderer.dispose(); setTorusViewCorrection(null);
  }
}
