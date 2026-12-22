import { TERRAIN_GENERATOR_ASTRA } from '@entropydrop/space-engine/worldgen/astra63/AstraSpec.ts';

interface Level {
  sample_size: number;
  byte_length: number;
}
interface Request<T extends Level> {
  key: string;
  available: T[]; // Coarsest first
  demand: { priority: number; sampleSize: number };
  previous?: { sampleSize: number };
}

/** Allocate the same source levels for a local bake and a remote snapshot.
 * Retain the 64 m coverage of the whole ring. Advance one step per zone
 * per pass, in distance order, so one district cannot block its neighbours.
 * Astra has unusually large urban 1 m levels. When travelling, fund the
 * current view first, then keep previous detail in the remaining space.
 * Other generators retain their existing refinement high-water policy. */
export function selectSurfaceLevels<T extends Level>(
  requests: Request<T>[], budgetBytes: number, version: number,
) {
  const travel = version === TERRAIN_GENERATOR_ASTRA;
  const queue = requests.map(({ key, available, demand, previous }) => {
    // A dead band avoids exchanging two large sources when walking along
    // their equal-distance boundary.
    const priority = demand.priority - (previous && previous.sampleSize < 64
      ? Math.min(128, Math.max(0, demand.priority) * 0.1) : 0);
    const retained = Math.min(demand.sampleSize, previous?.sampleSize ?? 64);
    return { key, available, priority, retained, demand, index: 0 };
  }).sort((a,b) => a.priority - b.priority);
  let used = 0;
  for (const currentView of travel ? [true, false] : [false]) {
    for (let round = 0; round < 6; round++) {
      let advanced = false;
      for (const item of queue) {
        const { available, index } = item;
        const current = available[index], next = available[index + 1];
        if (!next || current.sample_size <= (currentView ? item.demand.sampleSize : item.retained)) continue;
        const cost = next.byte_length - current.byte_length;
        if (available[0].sample_size === 64 && used + cost > budgetBytes) continue;
        used += cost;
        item.index++;
        advanced = true;
      }
      if (!advanced) break;
    }
  }
  return new Map(queue.map(item => [item.key, item.available[item.index]] as const));
}
