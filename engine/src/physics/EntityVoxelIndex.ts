import type { RuntimeVoxel, CollisionEntry, EntityNode } from '../contraption/EntityTypes.ts';
import { CollisionBoxIndex, type CollisionBounds } from './CollisionGeometry.ts';
import { MICRO_SIZE } from '../voxel/MicroGrid.ts';

export type IndexedVoxel<T> = CollisionBounds & { entry: T; order: number };

const INDEX_CHUNK_SIZE = 8;

type CellBucket<T> = CollisionBounds & {
  key: number;
  items: IndexedVoxel<T>[];
  subIndex?: CollisionBoxIndex<IndexedVoxel<T>>;
};

type IndexChunk<T> = {
  key: string;
  cx: number;
  cy: number;
  cz: number;
  bounds: CollisionBounds;
  itemCount: number;
  cells: Map<number, CellBucket<T>>;
  subIndex?: CollisionBoxIndex<CellBucket<T>>;
};

export class ChunkedVoxelIndex<T> {
  bounds: CollisionBounds;
  private readonly chunks = new Map<string, IndexChunk<T>>();
  private readonly itemMap = new Map<T, { chunkKey: string; cellKey: number; index: number; voxel: IndexedVoxel<T> }>();
  private nextOrder = 0;
  private batchDepth = 0;
  private dirtyChunks = new Map<string, Set<number>>();

  get size(): number { return this.itemMap.size; }

  constructor(items: IndexedVoxel<T>[] = []) {
    this.bounds = {
      minX: Infinity, minY: Infinity, minZ: Infinity,
      maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity
    };
    for (const item of items) {
      this.addItem(item, false);
      if (item.order >= this.nextOrder) this.nextOrder = item.order + 1;
    }
    this.rebuildAllChunkSubIndexes();
    this.recomputeBounds();
  }

  private static cellKeyFor(x: number, y: number, z: number, cx: number, cy: number, cz: number): number {
    const lx = Math.max(0, Math.min(INDEX_CHUNK_SIZE - 1, Math.floor(x) - cx * INDEX_CHUNK_SIZE));
    const ly = Math.max(0, Math.min(INDEX_CHUNK_SIZE - 1, Math.floor(y) - cy * INDEX_CHUNK_SIZE));
    const lz = Math.max(0, Math.min(INDEX_CHUNK_SIZE - 1, Math.floor(z) - cz * INDEX_CHUNK_SIZE));
    return (lx << 6) | (ly << 3) | lz;
  }

  private static recomputeCellBounds<T>(cell: CellBucket<T>) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const items = cell.items;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it.minX < minX) minX = it.minX;
      if (it.minY < minY) minY = it.minY;
      if (it.minZ < minZ) minZ = it.minZ;
      if (it.maxX > maxX) maxX = it.maxX;
      if (it.maxY > maxY) maxY = it.maxY;
      if (it.maxZ > maxZ) maxZ = it.maxZ;
    }
    cell.minX = minX; cell.minY = minY; cell.minZ = minZ;
    cell.maxX = maxX; cell.maxY = maxY; cell.maxZ = maxZ;
  }

  private static recomputeChunkBounds<T>(chunk: IndexChunk<T>) {
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const cell of chunk.cells.values()) {
      if (cell.minX < minX) minX = cell.minX;
      if (cell.minY < minY) minY = cell.minY;
      if (cell.minZ < minZ) minZ = cell.minZ;
      if (cell.maxX > maxX) maxX = cell.maxX;
      if (cell.maxY > maxY) maxY = cell.maxY;
      if (cell.maxZ > maxZ) maxZ = cell.maxZ;
    }
    chunk.bounds = { minX, minY, minZ, maxX, maxY, maxZ };
  }

  private markDirty(chunkKey: string, cellKey: number) {
    let set = this.dirtyChunks.get(chunkKey);
    if (!set) this.dirtyChunks.set(chunkKey, set = new Set());
    set.add(cellKey);
  }

  private addItem(voxel: IndexedVoxel<T>, updateBounds = true) {
    const cx = Math.floor(voxel.minX / INDEX_CHUNK_SIZE);
    const cy = Math.floor(voxel.minY / INDEX_CHUNK_SIZE);
    const cz = Math.floor(voxel.minZ / INDEX_CHUNK_SIZE);
    const key = `${cx},${cy},${cz}`;
    let chunk = this.chunks.get(key);
    if (!chunk) {
      chunk = {
        key, cx, cy, cz,
        bounds: {
          minX: voxel.minX, minY: voxel.minY, minZ: voxel.minZ,
          maxX: voxel.maxX, maxY: voxel.maxY, maxZ: voxel.maxZ
        },
        itemCount: 0,
        cells: new Map()
      };
      this.chunks.set(key, chunk);
    } else {
      if (voxel.minX < chunk.bounds.minX) chunk.bounds.minX = voxel.minX;
      if (voxel.minY < chunk.bounds.minY) chunk.bounds.minY = voxel.minY;
      if (voxel.minZ < chunk.bounds.minZ) chunk.bounds.minZ = voxel.minZ;
      if (voxel.maxX > chunk.bounds.maxX) chunk.bounds.maxX = voxel.maxX;
      if (voxel.maxY > chunk.bounds.maxY) chunk.bounds.maxY = voxel.maxY;
      if (voxel.maxZ > chunk.bounds.maxZ) chunk.bounds.maxZ = voxel.maxZ;
    }

    const cellKey = ChunkedVoxelIndex.cellKeyFor(voxel.minX, voxel.minY, voxel.minZ, cx, cy, cz);
    let cell = chunk.cells.get(cellKey);
    if (!cell) {
      cell = {
        key: cellKey,
        minX: voxel.minX, minY: voxel.minY, minZ: voxel.minZ,
        maxX: voxel.maxX, maxY: voxel.maxY, maxZ: voxel.maxZ,
        items: []
      };
      chunk.cells.set(cellKey, cell);
    } else {
      if (voxel.minX < cell.minX) cell.minX = voxel.minX;
      if (voxel.minY < cell.minY) cell.minY = voxel.minY;
      if (voxel.minZ < cell.minZ) cell.minZ = voxel.minZ;
      if (voxel.maxX > cell.maxX) cell.maxX = voxel.maxX;
      if (voxel.maxY > cell.maxY) cell.maxY = voxel.maxY;
      if (voxel.maxZ > cell.maxZ) cell.maxZ = voxel.maxZ;
    }

    const index = cell.items.length;
    cell.items.push(voxel);
    chunk.itemCount++;
    this.itemMap.set(voxel.entry, { chunkKey: key, cellKey, index, voxel });

    if (updateBounds) {
      if (this.batchDepth > 0) {
        this.markDirty(key, cellKey);
      } else {
        cell.subIndex = cell.items.length > 16 ? new CollisionBoxIndex(cell.items) : undefined;
        chunk.subIndex = chunk.itemCount > 16 ? new CollisionBoxIndex([...chunk.cells.values()]) : undefined;
      }
      if (voxel.minX < this.bounds.minX) this.bounds.minX = voxel.minX;
      if (voxel.minY < this.bounds.minY) this.bounds.minY = voxel.minY;
      if (voxel.minZ < this.bounds.minZ) this.bounds.minZ = voxel.minZ;
      if (voxel.maxX > this.bounds.maxX) this.bounds.maxX = voxel.maxX;
      if (voxel.maxY > this.bounds.maxY) this.bounds.maxY = voxel.maxY;
      if (voxel.maxZ > this.bounds.maxZ) this.bounds.maxZ = voxel.maxZ;
    }
  }

  add(entry: T, minX: number, minY: number, minZ: number, size: number, order?: number): IndexedVoxel<T> {
    const ord = order !== undefined ? order : this.nextOrder++;
    const voxel: IndexedVoxel<T> = {
      minX, minY, minZ,
      maxX: minX + size, maxY: minY + size, maxZ: minZ + size,
      entry,
      order: ord
    };
    this.addItem(voxel, true);
    return voxel;
  }

  remove(entry: T): boolean {
    const mapping = this.itemMap.get(entry);
    if (!mapping) return false;
    this.itemMap.delete(entry);
    const chunk = this.chunks.get(mapping.chunkKey);
    if (!chunk) return false;
    const cell = chunk.cells.get(mapping.cellKey);
    if (!cell) return false;

    const lastIdx = cell.items.length - 1;
    if (mapping.index !== lastIdx) {
      const moved = cell.items[lastIdx];
      cell.items[mapping.index] = moved;
      const movedMapping = this.itemMap.get(moved.entry);
      if (movedMapping) movedMapping.index = mapping.index;
    }
    cell.items.pop();
    chunk.itemCount--;
    if (cell.items.length === 0) chunk.cells.delete(mapping.cellKey);

    if (this.batchDepth > 0) {
      if (chunk.itemCount === 0) this.chunks.delete(mapping.chunkKey);
      this.markDirty(mapping.chunkKey, mapping.cellKey);
      return true;
    }

    if (chunk.itemCount === 0) {
      this.chunks.delete(mapping.chunkKey);
    } else {
      if (cell.items.length > 0) {
        ChunkedVoxelIndex.recomputeCellBounds(cell);
        cell.subIndex = cell.items.length > 16 ? new CollisionBoxIndex(cell.items) : undefined;
      }
      ChunkedVoxelIndex.recomputeChunkBounds(chunk);
      chunk.subIndex = chunk.itemCount > 16 ? new CollisionBoxIndex([...chunk.cells.values()]) : undefined;
    }
    this.recomputeBounds();
    return true;
  }

  private rebuildAllChunkSubIndexes() {
    for (const chunk of this.chunks.values()) {
      for (const cell of chunk.cells.values()) {
        if (cell.items.length > 16) {
          cell.subIndex = new CollisionBoxIndex(cell.items);
        }
      }
      if (chunk.itemCount > 16) {
        chunk.subIndex = new CollisionBoxIndex([...chunk.cells.values()]);
      }
    }
  }

  /** Apply one edit atomically; rebuild each touched cell and chunk tree only once. */
  batchUpdate(update: () => void) {
    this.batchDepth++;
    try {
      update();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0 && this.dirtyChunks.size > 0) {
        for (const [key, dirtyCells] of this.dirtyChunks) {
          const chunk = this.chunks.get(key);
          if (!chunk) continue;
          for (const cellKey of dirtyCells) {
            const cell = chunk.cells.get(cellKey);
            if (!cell) continue;
            ChunkedVoxelIndex.recomputeCellBounds(cell);
            cell.subIndex = cell.items.length > 16 ? new CollisionBoxIndex(cell.items) : undefined;
          }
          ChunkedVoxelIndex.recomputeChunkBounds(chunk);
          chunk.subIndex = chunk.itemCount > 16 ? new CollisionBoxIndex([...chunk.cells.values()]) : undefined;
        }
        this.dirtyChunks.clear();
        this.recomputeBounds();
      }
    }
  }

  private recomputeBounds() {
    if (this.chunks.size === 0) {
      this.bounds = {
        minX: Infinity, minY: Infinity, minZ: Infinity,
        maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity
      };
      return;
    }
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (const chunk of this.chunks.values()) {
      if (chunk.bounds.minX < minX) minX = chunk.bounds.minX;
      if (chunk.bounds.minY < minY) minY = chunk.bounds.minY;
      if (chunk.bounds.minZ < minZ) minZ = chunk.bounds.minZ;
      if (chunk.bounds.maxX > maxX) maxX = chunk.bounds.maxX;
      if (chunk.bounds.maxY > maxY) maxY = chunk.bounds.maxY;
      if (chunk.bounds.maxZ > maxZ) maxZ = chunk.bounds.maxZ;
    }
    this.bounds = { minX, minY, minZ, maxX, maxY, maxZ };
  }

  query(bounds: CollisionBounds): IndexedVoxel<T>[] {
    return this.queryMatchingBounds(candidate => candidate.maxX >= bounds.minX && candidate.minX <= bounds.maxX
      && candidate.maxY >= bounds.minY && candidate.minY <= bounds.maxY
      && candidate.maxZ >= bounds.minZ && candidate.minZ <= bounds.maxZ);
  }

  queryMatchingBounds(intersects: (bounds: CollisionBounds) => boolean): IndexedVoxel<T>[] {
    if (this.chunks.size === 0 || !intersects(this.bounds)) return [];
    const matches: IndexedVoxel<T>[] = [];
    for (const chunk of this.chunks.values()) {
      if (!intersects(chunk.bounds)) continue;
      if (chunk.subIndex) {
        const hitCells = chunk.subIndex.queryMatchingBounds(intersects);
        for (let i = 0; i < hitCells.length; i++) {
          const cell = hitCells[i];
          if (cell.subIndex) {
            matches.push(...cell.subIndex.queryMatchingBounds(intersects));
          } else {
            const items = cell.items;
            for (let j = 0; j < items.length; j++) {
              if (intersects(items[j])) matches.push(items[j]);
            }
          }
        }
      } else {
        for (const cell of chunk.cells.values()) {
          if (!intersects(cell)) continue;
          const items = cell.items;
          for (let j = 0; j < items.length; j++) {
            if (intersects(items[j])) matches.push(items[j]);
          }
        }
      }
    }
    return matches;
  }
}

/** Geometry stays in component coordinates; poses never invalidate this index. */
export function buildEntityVoxelIndexes<T extends RuntimeVoxel | CollisionEntry>(entries: readonly T[], rootId: string, _collision: boolean) {
  const groups = new Map<string, IndexedVoxel<T>[]>();
  entries.forEach((entry, order) => {
    const id = entry.entityId || rootId;
    const minX = 'localX' in entry ? entry.localX : entry.x * MICRO_SIZE;
    const minY = 'localY' in entry ? entry.localY : entry.y * MICRO_SIZE;
    const minZ = 'localZ' in entry ? entry.localZ : entry.z * MICRO_SIZE;
    const size = 'span' in entry ? entry.span * MICRO_SIZE : entry.size || 1;
    let group = groups.get(id);
    if (!group) groups.set(id, group = []);
    group.push({ minX, minY, minZ, maxX: minX + size, maxY: minY + size,
      maxZ: minZ + size, entry, order });
  });
  return new Map([...groups].map(([id, entries]) => [id, new ChunkedVoxelIndex(entries)]));
}

/** Transform an AABB using center/extents, optionally unioning the old pose.
 * This covers every descendant voxel's previous/current world AABB, including
 * fast translations, rotations, and parented moving components. */
export function transformVoxelBounds(bounds: CollisionBounds, node: Pick<EntityNode, 'pivotLocal' | 'group' | 'previousWorldMatrix'>, out: CollisionBounds, swept = false) {
  const x = (bounds.minX + bounds.maxX) / 2 - node.pivotLocal.x;
  const y = (bounds.minY + bounds.maxY) / 2 - node.pivotLocal.y;
  const z = (bounds.minZ + bounds.maxZ) / 2 - node.pivotLocal.z;
  const hx = (bounds.maxX - bounds.minX) / 2;
  const hy = (bounds.maxY - bounds.minY) / 2;
  const hz = (bounds.maxZ - bounds.minZ) / 2;
  out.minX = out.minY = out.minZ = Infinity;
  out.maxX = out.maxY = out.maxZ = -Infinity;
  const count = swept && node.previousWorldMatrix ? 2 : 1;
  for (let i = 0; i < count; i++) {
    const m = (i === 0 ? node.group.matrixWorld : node.previousWorldMatrix!).elements;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
    const ex = Math.abs(m[0]) * hx + Math.abs(m[4]) * hy + Math.abs(m[8]) * hz + 1e-7;
    const ey = Math.abs(m[1]) * hx + Math.abs(m[5]) * hy + Math.abs(m[9]) * hz + 1e-7;
    const ez = Math.abs(m[2]) * hx + Math.abs(m[6]) * hy + Math.abs(m[10]) * hz + 1e-7;
    out.minX = Math.min(out.minX, cx - ex); out.maxX = Math.max(out.maxX, cx + ex);
    out.minY = Math.min(out.minY, cy - ey); out.maxY = Math.max(out.maxY, cy + ey);
    out.minZ = Math.min(out.minZ, cz - ez); out.maxZ = Math.max(out.maxZ, cz + ez);
  }
  return out;
}
