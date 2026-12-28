import { Chunk, CHUNK_SIZE_X, CHUNK_SIZE_Y, CHUNK_SIZE_Z } from './Chunk.ts';
import { MICRO_CELLS_PER_BLOCK, MICRO_DIVISIONS } from './MicroGrid.ts';
import { normalizeVoxelMaterialId, VoxelMaterialIds } from './VoxelMaterials.ts';

/** Convert unindexed generator output to immutable 1 m runs on the terrain
 * worker. Only chunk-local cells may share a directory with the chunk. */
export function indexTerrainDetails(packed: Uint32Array) {
  if (!packed.length || packed.length % 4 !== 0) return;
  const keys = new Uint32Array(packed.length / 4);
  const order = new Uint32Array(keys.length);
  for (let index = 0; index < keys.length; index++) {
    const i = index * 4, x = packed[i], y = packed[i + 1], z = packed[i + 2];
    if (x >= CHUNK_SIZE_X * MICRO_DIVISIONS || y >= CHUNK_SIZE_Y * MICRO_DIVISIONS
      || z >= CHUNK_SIZE_Z * MICRO_DIVISIONS) return;
    const parent = Chunk.getIndex(x >> 3, y >> 3, z >> 3);
    const slot = (x & 7) + (z & 7) * 8 + (y & 7) * 64;
    keys[index] = parent * MICRO_CELLS_PER_BLOCK + slot;
    order[index] = index;
  }
  // A stable sort preserves the last write at duplicate positions. Full
  // bricks use the same Y/Z/X slot order for direct reads as sparse ones.
  order.sort((a, b) => keys[a] - keys[b]);
  const records = new Uint32Array(packed.length);
  const bricks: number[] = [];
  let end = 0, materials = 0;
  for (let i = 0; i < order.length; i++) {
    const key = keys[order[i]];
    const next = i + 1 < order.length ? keys[order[i + 1]] : -1;
    if (next === key) continue;
    const offset = order[i] * 4;
    const value = packed[offset + 3];
    const material = normalizeVoxelMaterialId(value >>> 24);
    if (material !== VoxelMaterialIds.DEFAULT) materials++;
    records[end++] = packed[offset];
    records[end++] = packed[offset + 1];
    records[end++] = packed[offset + 2];
    records[end++] = (value & 0xffffff) | (material << 24);
    if ((key >> 9) !== (next >> 9)) {
      bricks.push(key >> 9, end, materials);
      materials = 0;
    }
  }
  return { records: records.subarray(0, end), bricks: new Uint32Array(bricks) };
}
