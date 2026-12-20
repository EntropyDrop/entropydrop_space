import type { World } from '../voxel/World.ts';
import { BlockTypes } from '../voxel/BlockTypes.ts';
import { MICRO_DIVISIONS as D, MICRO_SIZE } from '../voxel/MicroGrid.ts';
import type { RuntimeVoxel } from './EntityTypes.ts';
import type { ContraptionManager, LiftedTerrainDecoration } from './ContraptionManager.ts';

type Point = { x: number; y: number; z: number };
type Source = Point & { block: number; color: number; materialId: number; part?: string | null; micro?: boolean };

/** A single reader for synchronous and sliced selections. No terrain mutation
 * is allowed until all source records and the new entity are ready. */
export function planWorldAssembly(manager: ContraptionManager, world: World) {
  const micro = manager.microSelection?.slice();
  const sparse = manager.connectedSelection?.slice();
  const bounds = micro ? manager.getMicroSelectionBounds() : manager.getSelectionBounds();
  if (!bounds) return null;
  const scale = micro ? MICRO_SIZE : 1;
  const origin = { x: bounds.minX * scale, y: bounds.minY * scale, z: bounds.minZ * scale };
  const dy = bounds.maxY - bounds.minY + 1, dz = bounds.maxZ - bounds.minZ + 1;
  const total = micro?.length ?? sparse?.length ?? (bounds.maxX - bounds.minX + 1) * dy * dz;
  const blocks: RuntimeVoxel[] = [];
  const decorations: LiftedTerrainDecoration[] = [];
  const sources: Source[] = [];
  const parents = new Map<string, Source>();
  const revision = world.terrainVersion;
  let removed = 0;
  let applied = false;

  function standard(x: number, y: number, z: number) {
    const block = world.getBlock(x, y, z);
    if (block === BlockTypes.AIR) return null;
    return { x, y, z, block, color: world.getBlockColor(x, y, z), materialId: world.getBlockMaterial(x, y, z) };
  }

  function add(cell: Source) {
    const size = cell.micro ? MICRO_SIZE : 1;
    sources.push(cell);
    blocks.push({
      localX: cell.x * size - origin.x, localY: cell.y * size - origin.y, localZ: cell.z * size - origin.z,
      size, block: cell.block, color: cell.color, materialId: cell.materialId, part: cell.part,
    });
  }

  function read(index: number) {
    const before = blocks.length;
    if (micro) {
      const { x, y, z } = micro[index];
      const value = world.getMicroBlock(x, y, z);
      if (value) {
        const part = world.getMicroBlockPart(x, y, z);
        add({ x, y, z, micro: true, block: value.block, color: value.color, materialId: value.materialId ?? 0, part });
      } else {
        const wx = Math.floor(x / D), wy = Math.floor(y / D), wz = Math.floor(z / D);
        const key = [wx, wy, wz].join(',');
        const parent = parents.get(key) ?? standard(wx, wy, wz);
        if (parent) {
          if (!parents.has(key)) decorations.push(...manager.terrainDecorationsAt(wx, wy, wz));
          parents.set(key, parent);
          add({ ...parent, x, y, z, micro: true });
        }
      }
    } else {
      const { x, y, z } = sparse?.[index] ?? {
        x: origin.x + Math.floor(index / (dy * dz)), y: origin.y + Math.floor(index / dz) % dy, z: origin.z + index % dz,
      };
      const cell = standard(x, y, z);
      if (cell) {
        add(cell);
        decorations.push(...manager.terrainDecorationsAt(x, y, z));
      } else if (world.microVoxels.cells.size) {
        for (const m of world.getMicroBlocksInAABB({
          minX: x, minY: y, minZ: z, maxX: x + 1 - MICRO_SIZE, maxY: y + 1 - MICRO_SIZE, maxZ: z + 1 - MICRO_SIZE,
        })) {
          add({ x: m.x * D, y: m.y * D, z: m.z * D, micro: true, block: BlockTypes.COLOR_BLOCK,
            color: m.color, materialId: m.materialId, part: m.part });
        }
      }
    }
    return blocks.length - before;
  }

  function apply() {
    if (world.terrainVersion !== revision || applied) throw new Error('Terrain changed while assembling. Select again.');
    applied = true;
    for (const p of parents.values()) {
      if (!world.subdivideBlock(p.x, p.y, p.z)) throw new Error('Could not subdivide selected block.');
    }
    for (const c of sources) {
      const changed = c.micro ? world.removeMicroBlock(c.x, c.y, c.z)
        : world.setBlock(c.x, c.y, c.z, BlockTypes.AIR);
      if (!changed) throw new Error('Selected block changed before assembly.');
      removed++;
    }
  }

  function rollback() {
    if (!applied) return;
    for (let i = 0; i < removed; i++) {
      const c = sources[i];
      if (c.micro) world.setMicroBlock(c.x, c.y, c.z, c.color, c.part, c.materialId);
      else world.setBlock(c.x, c.y, c.z, c.block, true, c.color, c.materialId);
    }
    for (const p of parents.values()) world.setBlock(p.x, p.y, p.z, p.block, true, p.color, p.materialId);
    for (const { value } of decorations) {
      if (world.getBlock(value.x, value.y, value.z) !== BlockTypes.AIR) world.setTerrainDecoration(value);
    }
    applied = false;
  }
  return { blocks, decorations, origin, total, read, apply, rollback, reserve: () => world.reserveConversion(sources) };
}
export type WorldAssemblyPlan = NonNullable<ReturnType<typeof planWorldAssembly>>;
