import { TERRAIN_GENERATOR_ASTRA, ASTRA_CITY_ZONE, ASTRA_REFINEMENT, isAstraLandmarkFace } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import { monumentWindows, withinMonument } from '@entropydrop/space-engine/worldgen/astra63/AstraSites.ts';
import type { SurfaceZoneSnapshot, DistantChunkSnapshot, VoxelSurfaceMip } from '@entropydrop/space-engine/voxel/SurfaceZoneSnapshot.ts';
import { isEmissiveVoxelMaterial, isMetalVoxelMaterial } from '@entropydrop/space-engine/voxel/VoxelMaterials.ts';
import { readSurfaceBytes, surfaceByteLength, type SurfaceBytes } from './SurfaceCacheWrites.ts';

export const SURFACE_ZONE_SCHEMA_VERSION = 7;
export const SURFACE_ZONE_SAMPLES_PER_CHUNK_AXIS = 16;
export const SURFACE_ZONE_SIZE_CHUNKS = 32;
export const SURFACE_ZONE_HEADER_BYTES = 32;
export const SURFACE_ZONE_RECORD_BYTES = 8;
export const LEGACY_SURFACE_ZONE_RECORD_BYTES = 5;
// Seven volumetric mips in dense terrain-lab districts exceed 32 MiB. This
// matches the server's per-zone bound; residency/download budgets still apply.
export const MAX_SURFACE_ZONE_BYTES = 64 * 1024 * 1024;
/** Small overviews are cheaper to return directly than to stream in pieces. */
export const STREAM_SURFACE_BYTES = 128 * 1024;

/** Fine zones can exceed 12 MiB. Join streamed pieces only inside the
 * snapshot worker, or in the fallback when no worker is available. */
export function assembleSurfaceBytes(input: Uint8Array | Uint8Array[], expectedLength: number) {
  if (!Number.isSafeInteger(expectedLength) || expectedLength < 1 || expectedLength > MAX_SURFACE_ZONE_BYTES) return;
  if (!Array.isArray(input)) return input.byteLength === expectedLength ? input : undefined;
  if (input.reduce((sum, chunk) => sum + chunk.byteLength, 0) !== expectedLength) return;
  if (input.length === 1) return input[0];
  const bytes = new Uint8Array(expectedLength);
  let offset = 0;
  for (const chunk of input) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
export const SURFACE_LOD_SIZES = [2, 4, 8, 16, 32, 64] as const;

export interface SurfaceCacheRecord {
  digest: string;
  bytes: Uint8Array;
  codec?: 'gzip';
  encodingVersion?: 1;
  rawSize?: number;
}

/** Compress a surface snapshot record with gzip when it reduces stored size. */
export async function encodeSurfaceCacheRecord(digest: string, bytes: SurfaceBytes): Promise<SurfaceCacheRecord> {
  const size = surfaceByteLength(bytes);
  if (size >= 1024 && typeof CompressionStream === 'function' && typeof DecompressionStream === 'function') {
    try {
      const source = bytes instanceof Uint8Array ? new Blob([bytes as Uint8Array<ArrayBuffer>]) : bytes;
      const stream = source.stream().pipeThrough(new CompressionStream('gzip'));
      const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
      if (compressed.byteLength < size) {
        return { digest, bytes: compressed, codec: 'gzip', rawSize: size, encodingVersion: 1 };
      }
    } catch { /* Compression is optional, just like the disk cache. */ }
  }
  return { digest, bytes: await readSurfaceBytes(bytes), encodingVersion: 1 };
}

/** Decode a surface snapshot record from IndexedDB while enforcing declared bounds. */
export async function decodeSurfaceCacheRecord(row: SurfaceCacheRecord): Promise<Uint8Array | undefined> {
  if (!(row?.bytes instanceof Uint8Array) || row.bytes.byteLength > MAX_SURFACE_ZONE_BYTES) return undefined;
  // Existing v1 rows remain usable; the authenticated manifest still checks their hash.
  if (row.codec === undefined) return row.bytes;
  if (row.codec !== 'gzip' || typeof DecompressionStream !== 'function'
    || !Number.isSafeInteger(row.rawSize) || row.rawSize! < 1 || row.rawSize! > MAX_SURFACE_ZONE_BYTES) return undefined;
  const reader = new Blob([row.bytes as Uint8Array<ArrayBuffer>]).stream()
    .pipeThrough(new DecompressionStream('gzip')).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > row.rawSize!) {
        await reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(value);
    }
    if (length !== row.rawSize) return undefined;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return bytes;
  } catch { return undefined; }
  finally { reader.releaseLock(); }
}

/** Parse and validate an EDSZ surface-zone snapshot without per-face allocations. */
export function parseSurfaceZoneSnapshot(bytes: Uint8Array): SurfaceZoneSnapshot {
  return decodeSurfaceZone(bytes);
}

/** Share the same immutable bytes with the cache and LOD worker. Only
 * validated VXL7 ranges are exposed. Regular typed decodes stay synchronous. */
export async function parseStreamingSurfaceZone(source: SurfaceBytes) {
  const bytes = await readSurfaceBytes(source);
  if (typeof Blob === 'undefined' || bytes[4] !== 7 || bytes.byteLength > MAX_SURFACE_ZONE_BYTES) {
    return { zone: decodeSurfaceZone(bytes), source };
  }
  const immutable = source instanceof Uint8Array
    ? new Blob([source.buffer instanceof ArrayBuffer ? source as Uint8Array<ArrayBuffer> : source.slice()])
    : source;
  return { zone: decodeSurfaceZone(bytes, immutable), source: immutable };
}

function decodeSurfaceZone(bytes: Uint8Array, immutable?: Blob): SurfaceZoneSnapshot {
  if (bytes.byteLength < SURFACE_ZONE_HEADER_BYTES) {
    throw new Error('Space surface-zone snapshot is truncated.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const schemaVersion = view.getUint8(4);
  const sampleSize = schemaVersion >= 4 ? view.getUint8(5) : undefined;
  const samplesPerChunkAxis = sampleSize ? 16 / sampleSize : view.getUint8(5);
  const zoneSizeChunks = view.getUint8(6);
  const recordBytes = view.getUint8(7);
  const zoneX = view.getUint16(8, true);
  const zoneZ = view.getUint16(10, true);
  const seed = view.getInt32(12, true);
  const terrainGeneratorVersion = view.getUint32(16, true);
  const sourceTerrainRevision = Number(view.getBigUint64(20, true));
  const recordCount = view.getUint32(28, true);
  const expectedRecords = zoneSizeChunks * zoneSizeChunks * samplesPerChunkAxis ** 2;
  const expectedBytes = SURFACE_ZONE_HEADER_BYTES + recordCount * recordBytes;
  const validMagic = bytes[0] === 0x45 && bytes[1] === 0x44 && bytes[2] === 0x53 && bytes[3] === 0x5a;
  const validSampleSize = schemaVersion >= 4
    ? (schemaVersion >= 6 && sampleSize === 1) || (SURFACE_LOD_SIZES as readonly number[]).includes(sampleSize!)
    : samplesPerChunkAxis === 8;
  if (
    !validMagic
    || schemaVersion < 3 || schemaVersion > 7
    || !validSampleSize
    || zoneSizeChunks !== SURFACE_ZONE_SIZE_CHUNKS
    || recordBytes !== (schemaVersion >= 5 ? SURFACE_ZONE_RECORD_BYTES : LEGACY_SURFACE_ZONE_RECORD_BYTES)
    || !Number.isSafeInteger(sourceTerrainRevision)
    || recordCount !== expectedRecords
    || (schemaVersion >= 5 ? bytes.byteLength < expectedBytes + 4 : bytes.byteLength !== expectedBytes)
    || bytes.byteLength > MAX_SURFACE_ZONE_BYTES
  ) {
    throw new Error('Invalid Space surface-zone snapshot.');
  }

  const heightsMicro = new Uint16Array(recordCount);
  const colors = new Uint8Array(recordCount * 3);
  const minHeightsMicro = schemaVersion >= 5 ? new Uint16Array(recordCount) : undefined;
  const colorErrors = schemaVersion >= 5 ? new Uint8Array(recordCount) : undefined;
  let offset = SURFACE_ZONE_HEADER_BYTES;
  const colorDelta = schemaVersion >= 5 ? 4 : 2;
  for (let index = 0, c = 0; index < recordCount; index++, c += 3) {
    const height = view.getUint16(offset, true);
    if (height > 2048) throw new Error('Invalid surface height.');
    heightsMicro[index] = height;
    const colorOffset = offset + colorDelta;
    colors[c] = bytes[colorOffset];
    colors[c + 1] = bytes[colorOffset + 1];
    colors[c + 2] = bytes[colorOffset + 2];
    if (minHeightsMicro && colorErrors) {
      const minHeight = view.getUint16(offset + 2, true);
      if (minHeight > height) throw new Error('Invalid surface error bound.');
      minHeightsMicro[index] = minHeight;
      colorErrors[index] = bytes[offset + 7];
    }
    offset += recordBytes;
  }
  let detailChunks: DistantChunkSnapshot[] | undefined;
  let voxelMips: VoxelSurfaceMip[] | undefined;
  let voxelBlobMips: SurfaceZoneSnapshot['voxelBlobMips'];
  if (schemaVersion >= 5) {
    detailChunks = [];
    const count = view.getUint32(offset, true);
    offset += 4;
    if (count > 1024) throw new Error('Invalid surface chunk count.');
    const seen = new Uint8Array(1024);
    for (let i = 0; i < count; i++) {
      if (offset + 14 > bytes.length) throw new Error('Truncated surface chunk.');
      const cx = bytes[offset], cz = bytes[offset + 1];
      const revision = Number(view.getBigUint64(offset + 2, true));
      const boxesCount = view.getUint32(offset + 10, true);
      offset += 14;
      const cell = cx * 32 + cz;
      if (cx >= 32 || cz >= 32 || seen[cell]
        || !Number.isSafeInteger(revision) || offset + boxesCount * 15 > bytes.length) {
        throw new Error('Invalid surface chunk.');
      }
      seen[cell] = 1;
      const boxes = new Uint16Array(boxesCount * 6), boxColors = new Uint8Array(boxesCount * 3);
      for (let b = 0, bo = 0, bc = 0; b < boxesCount; b++, bo += 6, bc += 3) {
        const x = view.getUint16(offset, true);
        const y = view.getUint16(offset + 2, true);
        const z = view.getUint16(offset + 4, true);
        const w = view.getUint16(offset + 6, true);
        const h = view.getUint16(offset + 8, true);
        const d = view.getUint16(offset + 10, true);
        if (!w || !h || !d || x + w > 128 || z + d > 128 || y + h > 2048) {
          throw new Error('Invalid surface solid bounds.');
        }
        boxes[bo] = x; boxes[bo + 1] = y; boxes[bo + 2] = z;
        boxes[bo + 3] = w; boxes[bo + 4] = h; boxes[bo + 5] = d;
        boxColors[bc] = bytes[offset + 12];
        boxColors[bc + 1] = bytes[offset + 13];
        boxColors[bc + 2] = bytes[offset + 14];
        offset += 15;
      }
      detailChunks.push({
        chunkX: zoneX * 32 + cx, chunkZ: zoneZ * 32 + cz,
        revision, boxes, colors: boxColors,
      });
    }
    if (schemaVersion === 7) {
      if (offset + 8 > bytes.length
        || bytes[offset] !== 0x56 || bytes[offset + 1] !== 0x58
        || bytes[offset + 2] !== 0x4c || bytes[offset + 3] !== 0x37) {
        throw new Error('Missing volumetric surface data.');
      }
      const sizes = [1, ...SURFACE_LOD_SIZES].filter(size => size >= sampleSize!);
      if (bytes[offset + 4] !== sizes.length) throw new Error('Invalid voxel mip count.');
      offset += 8;
      if (immutable) voxelBlobMips = [];
      else voxelMips = [];
      const monuments = terrainGeneratorVersion === TERRAIN_GENERATOR_ASTRA
        ? monumentWindows(seed,zoneX,zoneZ) : [];
      for (const cellSize of sizes) {
        if (offset + 8 > bytes.length || bytes[offset] !== cellSize) throw new Error('Invalid voxel mip level.');
        const faceCount = view.getUint32(offset + 4, true);
        offset += 8;
        const end = offset + faceCount * 16;
        if (end > bytes.length) throw new Error('Truncated voxel faces.');
        const hasLandmarks = terrainGeneratorVersion === TERRAIN_GENERATOR_ASTRA
          && zoneX === ASTRA_CITY_ZONE.x && zoneZ === ASTRA_CITY_ZONE.z;
        for (let at = offset; at < end; at += 16) {
          const x = view.getUint16(at, true);
          const y = view.getUint16(at + 2, true);
          const z = view.getUint16(at + 4, true);
          const w = view.getUint16(at + 6, true);
          const h = view.getUint16(at + 8, true);
          const dir = bytes[at + 10];
          const faceMaterial = bytes[at + 11];
          const regular = cellSize * 8;
          const fine = ((x | y | z | w | h) & (regular-1)) !== 0
            && ((hasLandmarks && isAstraLandmarkFace(x,y,z,w,h,dir >> 1))
              || withinMonument(monuments,x,y,z,w,h,dir >> 1));
          const unit = fine ? regular / ASTRA_REFINEMENT : regular;
          if (faceMaterial !== 0 && !isEmissiveVoxelMaterial(faceMaterial) && !isMetalVoxelMaterial(faceMaterial)) {
            throw new Error('Invalid voxel face emission.');
          }
          if (dir > 5 || !w || !h || (w % unit) !== 0 || (h % unit) !== 0
            || x > 4096 || y > 2048 || z > 4096
            || (x % unit) !== 0 || (y % unit) !== 0 || (z % unit) !== 0) {
            throw new Error('Invalid voxel face bounds.');
          }
          const dim = dir >> 1;
          const cDim = dim === 0 ? x : dim === 1 ? y : z;
          const cU = dim === 0 ? y : dim === 1 ? z : x;
          const cV = dim === 0 ? z : dim === 1 ? x : y;
          const bDim = dim === 1 ? 2048 : 4096;
          const bU = dim === 0 ? 2048 : 4096;
          const bV = dim === 2 ? 2048 : 4096;
          if (cU + w > bU || cV + h > bV || ((dir & 1) ? cDim < unit : cDim + unit > bDim)) {
            throw new Error('Invalid voxel face bounds.');
          }
        }
        if (immutable) voxelBlobMips!.push({ cellSize, faces: immutable.slice(offset, end) });
        else voxelMips!.push({ cellSize, faces: bytes.slice(offset, end) });
        offset = end;
      }
    }
    if (offset !== bytes.length) throw new Error('Unexpected surface snapshot trailer.');
  }
  return {
    ...(sampleSize === undefined ? {} : { sampleSize }),
    zoneX,
    zoneZ,
    seed,
    terrainGeneratorVersion,
    sourceTerrainRevision,
    zoneSizeChunks,
    samplesPerChunkAxis,
    heightsMicro,
    colors,
    minHeightsMicro,
    colorErrors,
    detailChunks,
    voxelMips,
    ...(voxelBlobMips && { voxelBlobMips }),
  };
}
