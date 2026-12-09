import type { CollisionEntry } from '../contraption/EntityTypes.ts';
/** Integer micro-grid boxes; authored voxels remain separate for editing/picking. */
export type CollisionBox = {
  x: number; y: number; z: number;
  spanX: number; spanY: number; spanZ: number;
  entityId: string;
};
export type CollisionBounds = {
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
};

/** Merge only face-adjacent boxes with identical cross sections and ownership.
 * No voxel expansion, convex hulls, hole filling, or merging across joints. */
export function mergeCollisionCells(cells: readonly {
  x: number; y: number; z: number; span: number; entityId: string;
}[], maxSpan = Infinity): CollisionBox[] {
  return mergeCollisionBoxes(cells.map(cell => ({
    x: cell.x, y: cell.y, z: cell.z,
    spanX: cell.span, spanY: cell.span, spanZ: cell.span, entityId: cell.entityId,
  })), maxSpan);
}

/** The same face-adjacent merge for boxes that may already be non-cubic.
 * The input array and its boxes are consumed (boxes grow in place). */
export function mergeCollisionBoxes(input: CollisionBox[], maxSpan = Infinity): CollisionBox[] {
  let boxes = input;
  let previousCount: number;
  do {
    previousCount = boxes.length;
    for (const [axis, size, a, sizeA, b, sizeB] of [
      ['x', 'spanX', 'y', 'spanY', 'z', 'spanZ'],
      ['y', 'spanY', 'x', 'spanX', 'z', 'spanZ'],
      ['z', 'spanZ', 'x', 'spanX', 'y', 'spanY'],
    ] as const) {
      const groups = new Map<string, CollisionBox[]>();
      for (const box of boxes) {
        const key = `${box.entityId}:${box[a]},${box[sizeA]},${box[b]},${box[sizeB]}`;
        let group = groups.get(key);
        if (!group) groups.set(key, group = []);
        group.push(box);
      }
      boxes = [];
      for (const group of groups.values()) {
        group.sort((first, second) => first[axis] - second[axis]);
        let current: CollisionBox | undefined;
        for (const box of group) {
          if (current && current[axis] + current[size] === box[axis]
            && current[size] + box[size] <= maxSpan) {
            current[size] += box[size];
          } else {
            current = box;
            boxes.push(current);
          }
        }
      }
    }
  } while (boxes.length < previousCount);
  return boxes;
}

export function collisionBoundsOverlap(a: CollisionBounds, b: CollisionBounds): boolean {
  return a.maxX >= b.minX && a.minX <= b.maxX
    && a.maxY >= b.minY && a.minY <= b.maxY
    && a.maxZ >= b.minZ && a.minZ <= b.maxZ;
}

export function collisionBoundsOf(boxes: readonly CollisionBounds[]): CollisionBounds {
  const bounds = { minX: Infinity, minY: Infinity, minZ: Infinity,
    maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
  for (const box of boxes) {
    bounds.minX = Math.min(bounds.minX, box.minX);
    bounds.minY = Math.min(bounds.minY, box.minY);
    bounds.minZ = Math.min(bounds.minZ, box.minZ);
    bounds.maxX = Math.max(bounds.maxX, box.maxX);
    bounds.maxY = Math.max(bounds.maxY, box.maxY);
    bounds.maxZ = Math.max(bounds.maxZ, box.maxZ);
  }
  return bounds;
}

type IndexNode = CollisionBounds & { indices?: number[]; left?: IndexNode; right?: IndexNode };

/** A second collision level inside a complex entity. Indexed bounds include
 * previous/current poses so fast sweeps receive the same candidates as SAT. */
export class CollisionBoxIndex<T extends CollisionBounds> {
  readonly bounds: CollisionBounds;
  private readonly root: IndexNode;
  private readonly boxes: readonly T[];
  constructor(boxes: readonly T[]) {
    this.boxes = boxes;
    const count = boxes.length;
    if (count === 0) {
      this.root = {
        minX: Infinity, minY: Infinity, minZ: Infinity,
        maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity,
        indices: []
      };
      this.bounds = this.root;
      return;
    }
    const indices = new Int32Array(count);
    for (let i = 0; i < count; i++) indices[i] = i;
    const build = (start: number, end: number): IndexNode => {
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = start; i < end; i++) {
        const b = boxes[indices[i]];
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.minZ < minZ) minZ = b.minZ;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
        if (b.maxZ > maxZ) maxZ = b.maxZ;
      }
      const len = end - start;
      if (len <= 8) {
        const leaf = new Array<number>(len);
        for (let i = 0; i < len; i++) leaf[i] = indices[start + i];
        return { minX, minY, minZ, maxX, maxY, maxZ, indices: leaf };
      }
      const spanX = maxX - minX;
      const spanY = maxY - minY;
      const spanZ = maxZ - minZ;
      const sub = indices.subarray(start, end);
      if (spanX >= spanY && spanX >= spanZ) {
        sub.sort((a, b) => (boxes[a].minX + boxes[a].maxX) - (boxes[b].minX + boxes[b].maxX) || a - b);
      } else if (spanY >= spanZ) {
        sub.sort((a, b) => (boxes[a].minY + boxes[a].maxY) - (boxes[b].minY + boxes[b].maxY) || a - b);
      } else {
        sub.sort((a, b) => (boxes[a].minZ + boxes[a].maxZ) - (boxes[b].minZ + boxes[b].maxZ) || a - b);
      }
      const middle = start + (len >> 1);
      return { minX, minY, minZ, maxX, maxY, maxZ, left: build(start, middle), right: build(middle, end) };
    };
    this.root = build(0, count);
    this.bounds = this.root;
  }
  query(bounds: CollisionBounds): T[] {
    return this.queryMatchingBounds(candidate => collisionBoundsOverlap(candidate, bounds));
  }

  /** Broadphase existence check without allocating/sorting a result array. */
  intersects(bounds: CollisionBounds): boolean {
    const visit = (node: IndexNode): boolean => {
      if (!collisionBoundsOverlap(node, bounds)) return false;
      if (node.indices) return node.indices.some(index => collisionBoundsOverlap(this.boxes[index], bounds));
      return visit(node.left!) || visit(node.right!);
    };
    return visit(this.root);
  }

  /** Query a local-space tree through conservative transformed bounds. This
   * keeps a moving entity's authored geometry indexed without rebuilding a
   * world-space tree for every physics pose or camera ray. */
  queryMatchingBounds(intersects: (bounds: CollisionBounds) => boolean): T[] {
    const matches: number[] = [];
    const visit = (node: IndexNode) => {
      if (!intersects(node)) return;
      if (node.indices) {
        for (const index of node.indices) {
          if (intersects(this.boxes[index])) matches.push(index);
        }
      } else {
        visit(node.left!);
        visit(node.right!);
      }
    };
    visit(this.root);
    // Preserve solver contact order independently of tree partitioning.
    return matches.sort((a, b) => a - b).map(index => this.boxes[index]);
  }
}

/** Both individual and merged cells report dimensions in micro-grid units. */
export function collisionShapeSpans(cell: CollisionEntry | CollisionBox): [number, number, number] {
  return 'span' in cell ? [cell.span, cell.span, cell.span] : [cell.spanX, cell.spanY, cell.spanZ];
}
