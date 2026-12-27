import type { SurfaceZoneSnapshot } from '../voxel/SurfaceZoneSnapshot.ts';
import { TERRAIN_GENERATOR_ASTRA } from '../worldgen/astra63/AstraSpec.ts';

/** VXL7 retains the original vertical extrema even when a whole 16 or 32 m
 * cell is occupied by a thin bridge. Keep one conservative box per closed
 * 64 m brick, in zone-local eighths of a metre. A zero upper Y means empty.
 * The 3 KiB table replaces the decoded lattice, including for worker retries. */
export function summarizeVoxelZone(zone: Pick<SurfaceZoneSnapshot,
  'heightsMicro' | 'minHeightsMicro' | 'sampleSize' | 'terrainGeneratorVersion'>) {
  const { heightsMicro: heights, minHeightsMicro: minima } = zone;
  const step = (zone.sampleSize ?? 2) * 8, axis = 4096 / step;
  // Astra also contains quarter-scale meshes sharing the regular brick
  // index. They do not lie on the coarse lattice used by fitVoxelPlane.
  const bounds = minima && zone.terrainGeneratorVersion !== TERRAIN_GENERATOR_ASTRA
    ? new Uint16Array(8 * 4 * 8 * 6) : undefined;
  let low = Infinity, high = 0;
  for (let i = 0; i < heights.length; i++) {
    const h = heights[i], l = minima?.[i] ?? h;
    low = Math.min(low, l);
    high = Math.max(high, h);
    if (!bounds || h <= l || h > 2048) continue;
    const x = Math.floor(i / axis) * step, z = (i % axis) * step;
    // A column may cross several layers or contain cavities. Include the
    // full interval in every overlapping brick. Never infer an empty gap.
    for (let y = l >> 9; y <= ((h - 1) >> 9); y++) {
      const at = ((x >> 9) * 32 + y * 8 + (z >> 9)) * 6;
      if (!bounds[at + 4]) {
        bounds[at] = x; bounds[at + 1] = l; bounds[at + 2] = z;
      } else {
        bounds[at + 1] = Math.min(bounds[at + 1], l);
        bounds[at + 2] = Math.min(bounds[at + 2], z);
      }
      // X-major traversal visits columns in ascending X order.
      bounds[at + 3] = x + step;
      bounds[at + 4] = Math.max(bounds[at + 4], h);
      bounds[at + 5] = Math.max(bounds[at + 5], z + step);
    }
  }
  return { low, high, bounds };
}

/** Only move the grid planes immediately enclosing the known solid.
 * This map is strictly increasing on the original grid. Applying it to
 * both endpoints of every face keeps adjacent faces joined and prevents
 * even a one-cell-thick platform from collapsing. */
export function fitVoxelPlane(p: number, low: number, high: number, step: number) {
  return p < low && low - p < step ? low : p > high && p - high < step ? high : p;
}
