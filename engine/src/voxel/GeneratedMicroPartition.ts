import { TORUS_SIZE_X, TORUS_SIZE_Z } from '../torus/TorusWorld.ts';
import { MICRO_DIVISIONS } from './MicroGrid.ts';
import { isTranslucentVoxelMaterial } from './VoxelMaterials.ts';

const ROW = TORUS_SIZE_X * MICRO_DIVISIONS;
const PLANE = ROW * TORUS_SIZE_Z * MICRO_DIVISIONS;

export function microPartitionOrigin(packed: number) {
  return packed - (packed & 15) - (Math.floor(packed / ROW) & 15) * ROW
    - (Math.floor(packed / PLANE) & 15) * PLANE;
}

/** Eight 1 m bricks share one 2 m mesh partition. Each brick's records are
 * already in Y/Z/X order in the immutable terrain worker output. */
export class GeneratedMicroPartition {
  readonly origin: number;
  readonly key: string;
  readonly records: Uint32Array;
  private readonly chunkOrigin: number;
  readonly ranges: Uint32Array;
  readonly rangeStart: number;
  size = 0;
  materialCount = 0;
  minY = Infinity;
  maxY = -Infinity;

  constructor(mx: number, my: number, mz: number, chunkMx: number, chunkMz: number, records: Uint32Array,
    ranges: Uint32Array = new Uint32Array(16), rangeStart = 0) {
    this.origin = my * PLANE + mz * ROW + mx;
    this.key = `${mx / 16},${mz / 16},${my / 16}`;
    this.chunkOrigin = chunkMz * ROW + chunkMx;
    this.records = records;
    this.ranges = ranges;
    this.rangeStart = rangeStart;
  }

  addBrick(x: number, y: number, z: number, start: number, end: number, materials: number) {
    const range = this.rangeStart + ((x & 1) + (z & 1) * 2 + (y & 1) * 4) * 2;
    this.ranges[range] = start;
    this.ranges[range + 1] = end;
    this.size += (end - start) / 4;
    this.materialCount += materials;
    this.minY = Math.min(this.minY, this.records[start + 1]);
    this.maxY = Math.max(this.maxY, this.records[end - 3]);
  }

  valueAt(packed: number): number | undefined {
    return this.localValue(packed & 15, Math.floor(packed / PLANE) & 15, Math.floor(packed / ROW) & 15);
  }

  private localValue(x: number, y: number, z: number): number | undefined {
    const range = this.rangeStart + ((x >> 3) + (z >> 3) * 2 + (y >> 3) * 4) * 2;
    const start = this.ranges[range], end = this.ranges[range + 1];
    const slot = (x & 7) + (z & 7) * 8 + (y & 7) * 64;
    if (end - start === 512 * 4) return this.records[start + slot * 4 + 3];
    let lo = start / 4, hi = end / 4;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), i = mid * 4;
      const candidate = (this.records[i] & 7) + (this.records[i + 2] & 7) * 8 + (this.records[i + 1] & 7) * 64;
      if (candidate === slot) return this.records[i + 3];
      if (candidate < slot) lo = mid + 1;
      else hi = mid;
    }
    return undefined;
  }

  /** Does adding or removing this partition change a face owned by the
   * neighbor? Only aligned cell pairs can change the greedy mesh. The direction
   * is from this partition to the neighbor, including across a torus seam. */
  occludesNeighbor(neighbor: GeneratedMicroPartition, dx: number, dy: number, dz: number) {
    if (!dy && (this.maxY < neighbor.minY || neighbor.maxY < this.minY)) return false;
    // Each brick occupies two consecutive range slots in X/Z/Y bit order.
    // Check only the four touching brick pairs on the shared face.
    const bit = dx ? 2 : dz ? 4 : 8;
    const positive = dx + dy + dz > 0;
    const axis = dx ? 0 : dy ? 1 : 2;
    const edge = positive ? 15 : 0;
    const records = this.records;
    for (let r = 0; r < 16; r += 2) {
      if (Boolean(r & bit) !== positive) continue;
      const opposite = neighbor.rangeStart + (r ^ bit);
      if (neighbor.ranges[opposite] === neighbor.ranges[opposite + 1]) continue;
      const offset = this.rangeStart + r;
      for (let i = this.ranges[offset]; i < this.ranges[offset + 1]; i += 4) {
        if ((records[i + axis] & 15) !== edge) continue;
        const facing = neighbor.localValue((records[i] & 15) - dx * 15,
          (records[i + 1] & 15) - dy * 15, (records[i + 2] & 15) - dz * 15);
        // A solid face stays visible through glass. Glass against glass is hidden.
        if (facing !== undefined && (!isTranslucentVoxelMaterial(records[i + 3] >>> 24)
          || isTranslucentVoxelMaterial(facing >>> 24))) return true;
      }
    }
    return false;
  }

  *brickRuns(): Generator<Uint32Array> {
    for (let r = this.rangeStart; r < this.rangeStart + 16; r += 2) {
      if (this.ranges[r + 1] > this.ranges[r]) yield this.records.subarray(this.ranges[r], this.ranges[r + 1]);
    }
  }

  *offsets() {
    for (let r = this.rangeStart; r < this.rangeStart + 16; r += 2) {
      for (let i = this.ranges[r]; i < this.ranges[r + 1]; i += 4) yield i;
    }
  }

  packedKey(i: number) {
    return this.chunkOrigin + this.records[i] + this.records[i + 2] * ROW + this.records[i + 1] * PLANE;
  }

  *[Symbol.iterator]() {
    for (const i of this.offsets()) yield this.packedKey(i);
  }
}
