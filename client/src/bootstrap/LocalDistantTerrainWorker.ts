import { monumentWindows } from '@entropydrop/space-engine/worldgen/astra63/AstraSites.ts';
import { ASTRA_CITY_ZONE, TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { TerrainGenerator } from '@entropydrop/space-engine/worldgen/TerrainGenerator.ts';
import {
  encodeVoxelLevels,
  generateVoxelSurfaceZone,
} from '@entropydrop/space-engine/worldgen/VoxelSurfaceGenerator.ts';
import { getTerrainKernels } from '@entropydrop/space-engine/wasm/TerrainKernels.ts';
import type { SurfaceBytes } from './SurfaceCacheWrites.ts';

export const LOCAL_DISTANT_LOD_SIZES = [2, 4, 8, 16, 32, 64] as const;

export interface LocalSurfaceWorkerRequest {
  requestId: number;
  seed: number;
  version: number;
  zoneX: number;
  zoneZ: number;
}

export interface LocalSurfaceWorkerLevel {
  sampleSize: number;
  digest: string;
  byteLength: number;
  bytes: SurfaceBytes;
}

export interface LocalSurfaceWorkerResponse {
  requestId: number;
  zoneX: number;
  zoneZ: number;
  levels?: LocalSurfaceWorkerLevel[];
  error?: string;
}

function reduceSurfaceRecordsFallback(records: Uint8Array, axis: number): Uint8Array {
  const half = axis >> 1;
  const output = new Uint8Array(half * half * 8);
  const srcView = new DataView(records.buffer, records.byteOffset, records.byteLength);
  const dstView = new DataView(output.buffer);
  for (let x = 0; x < half; x++) {
    for (let z = 0; z < half; z++) {
      let maxH = 0;
      let minH = 65535;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let maxErr = 0;
      const samples: Array<[number, number, number]> = [];
      for (let dx = 0; dx < 2; dx++) {
        for (let dz = 0; dz < 2; dz++) {
          const offset = ((x * 2 + dx) * axis + (z * 2 + dz)) * 8;
          const h = srcView.getUint16(offset, true);
          const lo = srcView.getUint16(offset + 2, true);
          const r = records[offset + 4];
          const g = records[offset + 5];
          const b = records[offset + 6];
          const err = records[offset + 7];
          if (h > maxH) maxH = h;
          if (lo < minH) minH = lo;
          if (err > maxErr) maxErr = err;
          rSum += r;
          gSum += g;
          bSum += b;
          samples.push([r, g, b]);
        }
      }
      const rAvg = Math.round(rSum / 4);
      const gAvg = Math.round(gSum / 4);
      const bAvg = Math.round(bSum / 4);
      for (const [r, g, b] of samples) {
        const diff = Math.max(Math.abs(r - rAvg), Math.abs(g - gAvg), Math.abs(b - bAvg));
        if (diff > maxErr) maxErr = diff;
      }
      const dst = (x * half + z) * 8;
      dstView.setUint16(dst, maxH, true);
      dstView.setUint16(dst + 2, minH > maxH ? maxH : minH, true);
      output[dst + 4] = rAvg;
      output[dst + 5] = gAvg;
      output[dst + 6] = bAvg;
      output[dst + 7] = Math.min(255, maxErr);
    }
  }
  return output;
}

async function digestHex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const hash = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
  }
  // Deterministic 256-bit fallback when SubtleCrypto is unavailable on non-secure origins.
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    h0 = Math.imul(h0 ^ b, 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ (b + i), 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ ((b << 3) | (i & 7)), 0xc2b2ae35) >>> 0;
    h3 = Math.imul(h3 ^ (b * 31 + i), 0x27d4eb2f) >>> 0;
    h4 = Math.imul(h4 ^ (h0 >>> 7), 0x165667b1) >>> 0;
    h5 = Math.imul(h5 ^ (h1 >>> 11), 0x9e3779b1) >>> 0;
    h6 = Math.imul(h6 ^ (h2 >>> 13), 0x7f4a7c15) >>> 0;
    h7 = Math.imul(h7 ^ (h3 >>> 17), 0x94d049bb) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => v.toString(16).padStart(8, '0')).join('');
}

let cachedKey = '';
let cachedGenerator: TerrainGenerator | null = null;

function getGenerator(seed: number, version: number): TerrainGenerator {
  const key = `${seed}:${version}`;
  if (!cachedGenerator || cachedKey !== key) {
    cachedKey = key;
    cachedGenerator = new TerrainGenerator(seed, version);
  }
  return cachedGenerator;
}

self.onmessage = async (event: MessageEvent<LocalSurfaceWorkerRequest>) => {
  const { requestId, seed, version, zoneX, zoneZ } = event.data;
  try {
    const generator = getGenerator(seed, version);
    const kernels = getTerrainKernels();
    // Only the lake and districts touched by a sculpture need the 1 m
    // source (25 cm on the castings), including all four corner pieces.
    const survey = version === TERRAIN_GENERATOR_ASTRA && (
      (zoneX === ASTRA_CITY_ZONE.x && (zoneZ === ASTRA_CITY_ZONE.z || zoneZ === ASTRA_CITY_ZONE.z + 1))
      || monumentWindows(seed, zoneX, zoneZ).length > 0);
    // Ordinary offline snapshots begin at 2 m. Still reduce the complete 1 m
    // volume and height records, but never mesh a level we won't serialize.
    const volume = generateVoxelSurfaceZone(generator, zoneX, zoneZ, undefined, survey ? 1 : 2);
    let records: Uint8Array = volume.records;
    const levels: LocalSurfaceWorkerLevel[] = [];
    for (let size = 1; size <= 64; size *= 2) {
      if (size >= 2 || survey) {
        const bytes = encodeVoxelLevels(volume.levels.filter(level => level.cellSize >= size), 36 + records.length);
        const view = new DataView(bytes.buffer);
        bytes.set([69, 68, 83, 90, 7, size, 32, 8]);
        view.setUint16(8, zoneX, true);
        view.setUint16(10, zoneZ, true);
        view.setInt32(12, seed, true);
        view.setUint32(16, version, true);
        view.setBigUint64(20, 0n, true);
        view.setUint32(28, (512 / size) ** 2, true);
        bytes.set(records, 32);
        view.setUint32(32 + records.length, 0, true);
        const digest = await digestHex(bytes);
        // Both parsing and cache compression need the same immutable payload.
        // Construct the Blob once here so neither message has to clone the
        // multi-MiB array on the render thread. Overviews are read immediately.
        const shared = size < 64 && bytes.byteLength >= 128 * 1024 && typeof Blob === 'function'
          && typeof Blob.prototype.arrayBuffer === 'function';
        levels.push({ sampleSize: size, digest, byteLength: bytes.byteLength,
          bytes: shared ? new Blob([bytes]) : bytes });
      }
      if (size < 64) {
        records = kernels
          ? kernels.reduceSurfaceRecords(records, 512 / size)
          : reduceSurfaceRecordsFallback(records, 512 / size);
      }
    }

    const response: LocalSurfaceWorkerResponse = { requestId, zoneX, zoneZ, levels };
    self.postMessage(response, { transfer: levels.flatMap(level =>
      level.bytes instanceof Uint8Array ? [level.bytes.buffer] : []) });
  } catch (error) {
    const response: LocalSurfaceWorkerResponse = {
      requestId,
      zoneX,
      zoneZ,
      error: error instanceof Error ? error.message : String(error),
    };
    self.postMessage(response);
  }
};
