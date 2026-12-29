import { DEFAULT_BLOCK_COLOR, normalizeColor } from './BlockTypes.ts';
import { normalizeVoxelMaterialId } from './VoxelMaterials.ts';
import type { Group } from 'three';

/** A chunk only needs dirty notifications and neighboring chunk lookups. */
export interface ChunkWorld {
  markChunkDirty(cx: number, cz: number): void;
  worldToChunkCoords(wx: number, wz: number): { cx: number; cz: number };
  getChunk(cx: number, cz: number): Chunk | null | undefined;
}

// Voxel Chunk Data Storage (16x256x16)

export const CHUNK_SIZE_X = 16;
export const CHUNK_SIZE_Y = 256;
export const CHUNK_SIZE_Z = 16;
const CHUNK_VOLUME = CHUNK_SIZE_X * CHUNK_SIZE_Y * CHUNK_SIZE_Z;
export const DENSE_CHUNK_BYTES = CHUNK_VOLUME * (1 + 4 + 1);

type ChunkStorage = { blocks: Uint8Array; colors: Uint32Array; materials: Uint8Array; compactChannels?: boolean };

/** The worker can keep a generation buffer when most of its high rows are
 * empty. Check the actual values, including air edits above the occupied
 * bounds. Keep at least one entry to distinguish a detached buffer. */
export function trimDefaultTail<T extends Uint32Array | Uint8Array>(values: T, fill: number, recycled?: ArrayBuffer): T {
  let end = values.length;
  while (end > 1 && values[end - 1] === fill) end--;
  if (end > values.length * 0.75) return values;
  const bytes = end * values.BYTES_PER_ELEMENT;
  if (recycled && recycled.byteLength >= bytes && recycled.byteLength <= bytes * 1.125) {
    const ArrayType = values.constructor as { new(buffer: ArrayBuffer, offset: number, length: number): T };
    const prefix = new ArrayType(recycled, 0, end);
    prefix.set(values.subarray(0, end));
    return prefix;
  }
  return values.slice(0, end) as T;
}

export class Chunk {
  cx: number;
  cz: number;
  world: ChunkWorld | null;
  private blockData: Uint8Array;
  private colorData: Uint32Array;
  private materialData: Uint8Array;
  /** Deterministic 0.125 m cells: local mx,my,mz, RGB | material << 24. */
  terrainDetails: Uint32Array;
  /** Optional sorted 8x8x8 brick runs: local parent index, end offset in terrainDetails, material cell count. */
  terrainDetailBricks?: Uint32Array;
  mesh: Group | null;
  isDirty: boolean;
  hasGenerated: boolean;
  /** Changes whenever collision-relevant standard voxel data changes. */
  dataVersion: number;
  /** Newest data version represented by the currently published render mesh. */
  publishedDataVersion: number;
  /** Procedural chunks can be regenerated; edited chunks must survive streaming. */
  hasUserEdits: boolean;
  private minOccupiedY: number;
  private maxOccupiedY: number;
  private occupiedYBoundsDirty: boolean;

  constructor(cx: number, cz: number, world: ChunkWorld | null, storage?: ChunkStorage) {
    this.cx = cx;
    this.cz = cz;
    this.world = world;

    // Adopt transferred arrays without allocating and immediately discarding
    // another 384 KiB of backing storage on either side of the worker.
    const minLength = storage?.compactChannels ? 1 : CHUNK_VOLUME;
    if (storage && (storage.blocks.length < minLength || storage.blocks.length > CHUNK_VOLUME
      || storage.colors.length < minLength || storage.colors.length > CHUNK_VOLUME
      || storage.materials.length < minLength || storage.materials.length > CHUNK_VOLUME)) {
      throw new RangeError('Invalid chunk storage');
    }
    this.blockData = storage?.blocks ?? new Uint8Array(CHUNK_VOLUME);
    this.colorData = storage?.colors ?? new Uint32Array(CHUNK_VOLUME).fill(DEFAULT_BLOCK_COLOR);
    this.materialData = storage?.materials ?? new Uint8Array(CHUNK_VOLUME);
    this.terrainDetails = new Uint32Array(0);
    this.mesh = null;
    this.isDirty = true;
    this.hasGenerated = false;
    this.dataVersion = 0;
    this.publishedDataVersion = -1;
    this.hasUserEdits = false;
    this.minOccupiedY = CHUNK_SIZE_Y;
    this.maxOccupiedY = -1;
    this.occupiedYBoundsDirty = false;
  }

  static getIndex(lx: number, ly: number, lz: number) {
    return (ly * CHUNK_SIZE_Z + lz) * CHUNK_SIZE_X + lx;
  }

  /** Preserve the mutable, full-length array API for generation and editing.
   * Normal world queries and renderers only read the compact prefix. */
  get blocks() {
    if (this.blockData.length && this.blockData.length < CHUNK_VOLUME) this.blockData = this.copyBlocks();
    return this.blockData;
  }
  set blocks(value: Uint8Array) { this.blockData = value; }

  get colors() {
    if (this.colorData.length && this.colorData.length < CHUNK_VOLUME) this.colorData = this.copyColors();
    return this.colorData;
  }
  set colors(value: Uint32Array) { this.colorData = value; }

  get materials() {
    if (this.materialData.length && this.materialData.length < CHUNK_VOLUME) this.materialData = this.copyMaterials();
    return this.materialData;
  }
  set materials(value: Uint8Array) { this.materialData = value; }

  /** Remeshing needs independent dense buffers, even when the published
   * chunk can keep its compact, read-only representation. */
  copyBlocks() {
    return this.copyBytes(this.blockData);
  }

  copyColors() {
    if (this.colorData.length === CHUNK_VOLUME) return this.colorData.slice();
    const copy = new Uint32Array(CHUNK_VOLUME);
    copy.set(this.colorData);
    copy.fill(DEFAULT_BLOCK_COLOR, this.colorData.length);
    return copy;
  }

  copyMaterials() {
    return this.copyBytes(this.materialData);
  }

  private copyBytes(data: Uint8Array) {
    if (data.length === CHUNK_VOLUME) return data.slice();
    const copy = new Uint8Array(CHUNK_VOLUME);
    copy.set(data);
    return copy;
  }

  /** Only a retired chunk may hand its storage back to the generator. */
  get retiredBlockBuffer() {
    const blocks = this.blockData;
    return blocks.byteLength && blocks.byteLength === blocks.buffer.byteLength && blocks.buffer instanceof ArrayBuffer
      ? blocks.buffer : undefined;
  }

  get retiredColorBuffer() {
    const colors = this.colorData;
    return colors.byteLength >= 1024 && colors.byteLength === colors.buffer.byteLength && colors.buffer instanceof ArrayBuffer
      ? colors.buffer : undefined;
  }

  get hasDenseChannels() {
    return this.blockData.length === CHUNK_VOLUME && this.colorData.length === CHUNK_VOLUME && this.materialData.length === CHUNK_VOLUME;
  }

  blockAtIndex(index: number) {
    return index < this.blockData.length ? this.blockData[index] : 0;
  }

  colorAtIndex(index: number) {
    return index < this.colorData.length ? this.colorData[index] : DEFAULT_BLOCK_COLOR;
  }

  materialAtIndex(index: number) {
    return index < this.materialData.length ? this.materialData[index] : 0;
  }

  reuseGeneration = 0;

  /** Reuse the large typed-array allocation for another procedural chunk. */
  reuseAt(cx: number, cz: number, world: ChunkWorld | null) {
    this.reuseGeneration++;
    this.cx = cx;
    this.cz = cz;
    this.world = world;
    this.mesh = null;
    this.isDirty = true;
    this.hasGenerated = false;
    this.dataVersion++;
    this.publishedDataVersion = -1;
    this.hasUserEdits = false;
    this.terrainDetailBricks = undefined;
    this.terrainDetails = new Uint32Array(0);
    this.minOccupiedY = CHUNK_SIZE_Y;
    this.maxOccupiedY = -1;
    this.occupiedYBoundsDirty = false;
  }

  getLocalBlock(lx: number, ly: number, lz: number) {
    if (lx < 0 || lx >= CHUNK_SIZE_X || ly < 0 || ly >= CHUNK_SIZE_Y || lz < 0 || lz >= CHUNK_SIZE_Z) {
      return 0;
    }
    return this.blockAtIndex(Chunk.getIndex(lx, ly, lz));
  }

  getLocalColor(lx: number, ly: number, lz: number) {
    if (lx < 0 || lx >= CHUNK_SIZE_X || ly < 0 || ly >= CHUNK_SIZE_Y || lz < 0 || lz >= CHUNK_SIZE_Z) {
      return DEFAULT_BLOCK_COLOR;
    }
    return this.colorAtIndex(Chunk.getIndex(lx, ly, lz));
  }

  getLocalMaterial(lx: number, ly: number, lz: number) {
    if (lx < 0 || lx >= CHUNK_SIZE_X || ly < 0 || ly >= CHUNK_SIZE_Y || lz < 0 || lz >= CHUNK_SIZE_Z) {
      return 0;
    }
    return this.materialAtIndex(Chunk.getIndex(lx, ly, lz));
  }

  setLocalBlock(lx: number, ly: number, lz: number, blockType: number, color: number | string = DEFAULT_BLOCK_COLOR, materialId = 0) {
    if (lx < 0 || lx >= CHUNK_SIZE_X || ly < 0 || ly >= CHUNK_SIZE_Y || lz < 0 || lz >= CHUNK_SIZE_Z) {
      return false;
    }
    const idx = Chunk.getIndex(lx, ly, lz);
    const nextColor = normalizeColor(color);
    const nextMaterial = blockType === 0 ? 0 : normalizeVoxelMaterialId(materialId);
    const previousBlock = this.blockAtIndex(idx);
    if (previousBlock !== blockType || (blockType !== 0 && (
      this.colorAtIndex(idx) !== nextColor || this.materialAtIndex(idx) !== nextMaterial
    ))) {
      this.blocks[idx] = blockType;
      this.colors[idx] = nextColor;
      this.materials[idx] = nextMaterial;
      this.isDirty = true;
      this.dataVersion++;

      if (previousBlock === 0 && blockType !== 0 && !this.occupiedYBoundsDirty) {
        this.minOccupiedY = Math.min(this.minOccupiedY, ly);
        this.maxOccupiedY = Math.max(this.maxOccupiedY, ly);
      } else if (
        previousBlock !== 0
        && blockType === 0
        && (ly === this.minOccupiedY || ly === this.maxOccupiedY)
      ) {
        // Only removals at an extreme can shrink the range. Defer the scan
        // until a mesher or culler actually needs the bounds.
        this.occupiedYBoundsDirty = true;
      }

      // Mark neighbors dirty if on boundary
      if (lx === 0 && this.world) this.world.markChunkDirty(this.cx - 1, this.cz);
      if (lx === CHUNK_SIZE_X - 1 && this.world) this.world.markChunkDirty(this.cx + 1, this.cz);
      if (lz === 0 && this.world) this.world.markChunkDirty(this.cx, this.cz - 1);
      if (lz === CHUNK_SIZE_Z - 1 && this.world) this.world.markChunkDirty(this.cx, this.cz + 1);

      return true;
    }
    return false;
  }

  /** Reset reusable chunk arrays before deterministic terrain generation. */
  resetForTerrainGeneration() {
    if (this.blockData.length < CHUNK_VOLUME) this.blockData = new Uint8Array(CHUNK_VOLUME);
    else this.blockData.fill(0);
    if (this.colorData.length < CHUNK_VOLUME) this.colorData = new Uint32Array(CHUNK_VOLUME);
    this.colorData.fill(DEFAULT_BLOCK_COLOR);
    if (this.materialData.length < CHUNK_VOLUME) this.materialData = new Uint8Array(CHUNK_VOLUME);
    else this.materialData.fill(0);
    this.dataVersion++;
    this.minOccupiedY = CHUNK_SIZE_Y;
    this.maxOccupiedY = -1;
    this.occupiedYBoundsDirty = false;
    this.hasGenerated = false;
    this.isDirty = true;
    this.terrainDetailBricks = undefined;
    this.terrainDetails = new Uint32Array(0);
  }

  /** Terrain generation writes arrays directly, then publishes its exact bounds once. */
  setGeneratedOccupiedYRange(min: number, max: number) {
    this.minOccupiedY = Math.max(0, Math.min(CHUNK_SIZE_Y - 1, Math.floor(min)));
    this.maxOccupiedY = Math.max(-1, Math.min(CHUNK_SIZE_Y - 1, Math.floor(max)));
    this.occupiedYBoundsDirty = false;
  }

  /** Install buffers produced off-thread without replaying every voxel write. */
  installGeneratedData(
    blocks: Uint8Array,
    colors: Uint32Array,
    materials: Uint8Array,
    minOccupiedY: number,
    maxOccupiedY: number,
    hasUserEdits = false,
    terrainDetails: Uint32Array = new Uint32Array(0),
    terrainDetailBricks?: Uint32Array,
  ) {
    this.blocks = blocks;
    this.colors = colors;
    this.materials = materials;
    this.minOccupiedY = Math.max(0, Math.min(CHUNK_SIZE_Y - 1, Math.floor(minOccupiedY)));
    this.maxOccupiedY = Math.max(-1, Math.min(CHUNK_SIZE_Y - 1, Math.floor(maxOccupiedY)));
    this.occupiedYBoundsDirty = false;
    this.hasGenerated = true;
    this.hasUserEdits = hasUserEdits;
    this.terrainDetails = terrainDetails;
    this.terrainDetailBricks = terrainDetailBricks;
    this.isDirty = false;
    this.dataVersion++;
  }

  getOccupiedYRange(): { min: number; max: number } | null {
    if (this.occupiedYBoundsDirty) {
      let min = CHUNK_SIZE_Y;
      let max = -1;
      const layerSize = CHUNK_SIZE_X * CHUNK_SIZE_Z;

      for (let ly = 0; ly < CHUNK_SIZE_Y; ly++) {
        const start = ly * layerSize;
        const end = start + layerSize;
        for (let index = start; index < end; index++) {
          if (this.blockAtIndex(index) === 0) continue;
          min = Math.min(min, ly);
          max = ly;
          break;
        }
      }

      this.minOccupiedY = min;
      this.maxOccupiedY = max;
      this.occupiedYBoundsDirty = false;
    }

    if (this.maxOccupiedY < this.minOccupiedY) return null;
    return { min: this.minOccupiedY, max: this.maxOccupiedY };
  }

  getWorldOrigin() {
    return {
      x: this.cx * CHUNK_SIZE_X,
      y: 0,
      z: this.cz * CHUNK_SIZE_Z
    };
  }
}
