// Scratch storage reused across calls: ordering runs whenever a far tile is
// published or retired, for a couple of thousand sources at a time.
let tiles = new Int32Array(0), dependencies = new Uint16Array(0), parents = new Int32Array(0);
let offsets = new Int32Array(0), children = new Int32Array(0), next = new Int32Array(0);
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
    tiles = new Int32Array(capacity); next = new Int32Array(capacity); dependencies = new Uint16Array(capacity);
    parents = new Int32Array(capacity * 9); offsets = new Int32Array(capacity + 1); children = new Int32Array(capacity * 9);
  }
  for (let i = 0; i < total; i++) tiles[i] = tile(sources[i]) ?? -1;
  let begin = 0;
  const segment = (end: number) => {
    const length = end - begin;
    if (!length) return;
    // An earlier source in the same or a neighboring tile must stay earlier.
    // Each source has at most nine such parents (one per cell); record them,
    // then lay the reverse edges out contiguously, in source order.
    last.fill(-1); offsets.fill(0, 0, length + 1);
    for (let i = 0; i < length; i++) {
      const cell = tiles[begin + i], x = cell >> 4, z = cell & 15;
      let count = 0;
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        const previous = last[((x + dx + 128) % 128) * 16 + (z + dz + 16) % 16];
        if (previous >= 0) { parents[i * 9 + count++] = previous; offsets[previous + 1]++; }
      }
      dependencies[i] = count; last[cell] = i;
    }
    for (let i = 0; i < length; i++) offsets[i + 1] += offsets[i];
    for (let i = 0; i < length; i++) for (let k = 0; k < dependencies[i]; k++) children[offsets[parents[i * 9 + k]]++] = i;
    // The fill advanced every offset to its range's end: range p is [offsets[p - 1], offsets[p]).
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
      for (let at = index ? offsets[index - 1] : 0; at < offsets[index]; at++) {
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
