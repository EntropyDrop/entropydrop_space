// Scratch storage reused across calls: ordering runs whenever a far tile is
// published or retired, for a couple of thousand sources at a time.
let tiles = new Int32Array(0), dependencies = new Uint8Array(0);
let counts = new Uint8Array(0), children = new Int32Array(0), next = new Int32Array(0);
const last = new Int32Array(128 * 16);

/** Group storage pages while retaining the original order of neighboring tiles.
 * Coarse bent faces can meet/overlap at a tile boundary, so those dependencies
 * must survive batching. Unknown/foreign draws act as ordering barriers. */
export function orderVoxelPages<T>(sources: readonly T[], page: (source: T) => object,
  tile: (source: T) => number | undefined, result: T[] = []): T[] {
  const total = sources.length;
  result.length = total;
  if (tiles.length < total) {
    // Source tiles often arrive one at a time during flight. Grow the scratch
    // as a unit instead of replacing the arrays on every new high-water mark.
    const capacity = Math.max(total, tiles.length + Math.ceil(tiles.length / 2), 64);
    tiles = new Int32Array(capacity); next = new Int32Array(capacity); dependencies = new Uint8Array(capacity);
    counts = new Uint8Array(capacity); children = new Int32Array(capacity * 9);
  }
  for (let i = 0; i < total; i++) {
    const cell = tile(sources[i]);
    tiles[i] = cell !== undefined && Number.isInteger(cell) && cell >= 0 && cell < last.length ? cell : -1;
  }
  let begin = 0;
  const segment = (end: number) => {
    const length = end - begin;
    if (!length) return;
    // Earlier draws in the same cell form a chain. Its previous draw
    // already depends on every earlier neighbor, so only link neighbors
    // that appeared since then. Each parent can now unblock at most one
    // child per adjacent cell plus one in its own. Keep children in source
    // order so the page queues receive the same tie breaks.
    last.fill(-1); counts.fill(0, 0, length);
    for (let i = 0; i < length; i++) {
      const cell = tiles[begin + i], x = cell >> 4, z = cell & 15;
      const first = Math.max(0, last[cell]);
      let count = 0;
      for (let dx = -1; dx <= 1; dx++) {
        const base = ((x + dx) & 127) << 4;
        for (let dz = -1; dz <= 1; dz++) {
          const previous = last[base | ((z + dz) & 15)];
          if (previous < first) continue;
          children[previous * 9 + counts[previous]++] = i;
          count++;
        }
      }
      dependencies[i] = count; last[cell] = i;
    }
    // A source becomes ready once. Link it into its page's FIFO in the
    // shared scratch space instead of growing arrays of thousands of IDs.
    type Queue = { head: number; tail: number };
    const queues = new Map<object, Queue>();
    const ready = (index: number) => {
      const key = page(sources[begin + index]);
      const queue = queues.get(key);
      next[index] = -1;
      if (!queue) queues.set(key, { head: index, tail: index });
      else {
        if (queue.head < 0) queue.head = index;
        else next[queue.tail] = index;
        queue.tail = index;
      }
    };
    for (let i = 0; i < length; i++) if (!dependencies[i]) ready(i);
    // Stay on one page while it has ready draws, then move to the page
    // holding the earliest ready draw.
    let queue: Queue | undefined;
    for (let draw = begin; draw < end; draw++) {
      if (!queue || queue.head < 0) {
        let earliest = Infinity;
        for (const candidate of queues.values()) if (candidate.head >= 0 && candidate.head < earliest) {
          queue = candidate; earliest = candidate.head;
        }
      }
      const index: number = queue!.head;
      queue!.head = next[index];
      result[draw] = sources[begin + index];
      for (let at = index * 9, end = at + counts[index]; at < end; at++) {
        const child = children[at];
        if (--dependencies[child] === 0) ready(child);
      }
    }
  };
  for (let i = 0; i < total; i++) if (tiles[i] < 0) {
    segment(i); result[i] = sources[i]; begin = i + 1;
  }
  segment(total); return result;
}
