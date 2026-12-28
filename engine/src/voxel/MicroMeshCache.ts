import type { MicroMeshData } from './MicroMeshSnapshot.ts';

// Bound both the comparison cost and retained array storage. Large authored
// or dense partitions go straight to the normal worker path.
const SETS = 1024;
const WAYS = 4;
const MAX_INPUT_WORDS = 512;
const MAX_SET_BYTES = 4096;

export type MicroMeshCandidate = {
  slot: number;
  minY: number;
  height: number;
  linear: Float64Array;
  cells: Uint32Array;
  bytes: number;
  mesh?: MicroMeshData;
};

function matches(entry: MicroMeshCandidate, cells: Uint32Array, length: number,
  minY: number, height: number, linear: Float64Array) {
  if (entry.minY !== minY || entry.height !== height || entry.linear !== linear
    || entry.cells.length !== length) return false;
  for (let i = 0; i < length; i++) if (entry.cells[i] !== cells[i]) return false;
  return true;
}

/** Small repeated details often have identical mesher input, including the
 * one-cell halo. Local coordinates make the result independent of X/Z.
 * Each set keeps at most four recent results sharing 4 KiB (4 MiB total). */
export class MicroMeshCache {
  private readonly entries: (MicroMeshCandidate[] | undefined)[] = new Array(SETS);

  probe(scratch: Uint32Array, length: number, minY: number, height: number, linear: Float64Array): MicroMeshCandidate | undefined {
    if (length > MAX_INPUT_WORDS) return;
    let h = minY * 31 + height;
    for (let i = 0; i < length; i++) h = Math.imul(h ^ scratch[i], 16777619);
    const slot = (h ^ (h >>> 16)) & (SETS - 1);
    const set = this.entries[slot];
    // The hash only selects a set. Check the entire input before promotion.
    if (set) for (let i = 0; i < set.length; i++) {
      const entry = set[i];
      if (!matches(entry, scratch, length, minY, height, linear)) continue;
      for (; i > 0; i--) set[i] = set[i - 1];
      set[0] = entry;
      return entry;
    }
    return { slot, minY, height, linear, cells: scratch.slice(0, length), bytes: 0 };
  }

  remember(candidate: MicroMeshCandidate, mesh: MicroMeshData) {
    const bytes = candidate.cells.byteLength + mesh.positions.byteLength + mesh.normals.byteLength
      + mesh.colors.byteLength + mesh.indices.byteLength;
    if (bytes > MAX_SET_BYTES) return;
    const set = this.entries[candidate.slot] ??= [];
    let remaining = MAX_SET_BYTES - bytes, keep = 0;
    for (const previous of set) {
      // Two workers can finish the same input before the first is published.
      if (matches(previous, candidate.cells, candidate.cells.length, candidate.minY, candidate.height, candidate.linear)) return;
      if (keep === WAYS - 1 || previous.bytes > remaining) break;
      remaining -= previous.bytes;
      keep++;
    }
    candidate.bytes = bytes;
    candidate.mesh = mesh;
    set.length = keep;
    set.unshift(candidate);
  }
}
