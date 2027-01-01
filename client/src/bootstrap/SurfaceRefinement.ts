import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';
import type { SurfaceZoneDemand } from '@entropydrop/space-engine/render/DistantSurfaceLayer.ts';

interface Level {
  sample_size: number;
  byte_length: number;
}
interface Request<T extends Level> {
  key: string;
  available: T[]; // Coarsest first
  demand: SurfaceZoneDemand;
  previous?: { sampleSize: number };
}

/** Allocate the same source levels for a local bake and a remote snapshot.
 * Retain the 64 m coverage of the whole ring. Advance one step per zone
 * per pass, in distance order, so one district cannot block its neighbours.
 * Astra has unusually large urban 1 m levels. When travelling, fund the
 * current view first, then keep previous detail in the remaining space.
 * Ultra funds the ordinary view, then the requested far detail, then
 * whole snapshots that are still installed. This protects near sources
 * when a user reduces the budget or crosses into a new district. */
export function selectSurfaceLevels<T extends Level>(
  requests: Request<T>[], budgetBytes: number, version: number,
) {
  const passes: ('base' | 'current' | 'retained')[] = [];
  const ultra = requests.some(item => item.demand.baseSampleSize !== undefined);
  if (ultra) passes.push('base', 'current');
  else {
    if (version === TERRAIN_GENERATOR_ASTRA) passes.push('current');
    passes.push('retained');
  }
  const queue = requests.map(({ key, available, demand, previous }) => {
    // A dead band avoids exchanging two large sources when walking along
    // their equal-distance boundary.
    const priority = demand.priority - (previous && previous.sampleSize < 64
      ? Math.min(128, Math.max(0, demand.priority) * 0.1) : 0);
    const installed = previous?.sampleSize ?? 64;
    const retained = ultra ? installed : Math.min(demand.sampleSize, installed);
    // An entry overview can cap resolution more strictly than the base view.
    const base = Math.max(demand.sampleSize, demand.baseSampleSize ?? demand.sampleSize);
    return { key, available, priority, retained, base, current: demand.sampleSize, index: 0 };
  }).sort((a,b) => a.priority - b.priority);
  let used = 0, largestBaseStep = 0;
  for (const pass of passes) {
    for (let round = 0; round < 6; round++) {
      let advanced = false;
      for (const item of queue) {
        const { available, index } = item;
        const current = available[index], next = available[index + 1];
        if (!next || current.sample_size <= item[pass]) continue;
        const cost = next.byte_length - current.byte_length;
        if (available[0].sample_size === 64) {
          if (used + cost > budgetBytes) continue;
          if (pass === 'base') largestBaseStep = Math.max(largestBaseStep, cost);
          if (ultra && pass === 'current' && next.sample_size < item.retained) {
            // Up to four nearby districts can cross a level boundary
            // together. Leave room for the cost difference before loading
            // cheap optional levels. Installed levels may use this space.
            const margin = Math.min(budgetBytes / 4, 4 * Math.max(0, largestBaseStep - cost));
            if (used + cost + margin > budgetBytes) continue;
          }
        }
        used += cost;
        item.index++;
        advanced = true;
      }
      if (!advanced) break;
    }
  }
  if (ultra) {
    // Rank surplus detail by projected cell size. A nearby 1 m source
    // and a 4 m source four times farther away get the same priority.
    // Only reuse a whole installed level. Loading a different, intermediate
    // level just to fill spare bytes causes churn on long return trips.
    const spare = queue.filter(item => item.available[item.index].sample_size > item.retained);
    spare.sort((a, b) => a.priority / a.retained - b.priority / b.retained);
    for (const item of spare) {
      const current = item.available[item.index];
      const index = item.available.findIndex(level => level.sample_size === item.retained);
      if (index < 0) continue;
      const cost = item.available[index].byte_length - current.byte_length;
      if (used + cost > budgetBytes) continue;
      used += cost;
      item.index = index;
    }
  }
  return new Map(queue.map(item => [item.key, item.available[item.index]] as const));
}
