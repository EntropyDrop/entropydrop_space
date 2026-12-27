import { TORUS_SIZE_X, TORUS_SIZE_Z, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { wrappedAxisDelta } from './RemotePlayerMotion.ts';

export type Point = { x: number; y: number; z: number };
export type Ground = Pick<World, 'getStandardCollisionBoxesInAABB' | 'getMicroCollisionBoxesInAABB'
  | 'getTerrainDecorationCollisionBoxesInAABB'>;

// Read the same published terrain as the player. A pet is cosmetic and never
// contributes a collider, pushes a vehicle or writes into a shared world.
export function companionFloor(world: Ground, x: number, y: number, z: number, height: number,
  halfX = 0, halfZ = 0, r = height * .31) {
  const bounds = { minX: x - r - halfX, minY: y - 2.1, minZ: z - r - halfZ,
    maxX: x + r + halfX, maxY: y + 1.05 + height, maxZ: z + r + halfZ };
  const boxes = world.getStandardCollisionBoxesInAABB(bounds);
  boxes.push(...world.getMicroCollisionBoxesInAABB(bounds), ...world.getTerrainDecorationCollisionBoxesInAABB(bounds));
  let top = -Infinity;
  for (const b of boxes) {
    if (b.maxY <= y + 1.05 && b.maxY > top) top = b.maxY;
  }
  if (!Number.isFinite(top) || boxes.some(b => b.maxY > top && b.minY < top + height)) return null;
  return top;
}

// Sample closer than the smallest pet's footprint, even on a slow frame.
// Each step starts at the previous foothold, independently of the owner's altitude.
export function walkFloor(world: Ground, from: Point, dx: number, dz: number, height: number) {
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / .25));
  const sx = dx / steps, sz = dz / steps;
  let y = from.y;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + sx * i, z = from.z + sz * i;
    // A diagonal can graze a solid corner between two otherwise valid samples.
    if (sx && sz && companionFloor(world, wrapX(x - sx / 2), y, wrapZ(z - sz / 2), height,
      Math.abs(sx) / 2, Math.abs(sz) / 2) === null) return null;
    const floor = companionFloor(world, wrapX(x), y, wrapZ(z), height);
    if (floor === null) return null;
    y = floor;
  }
  return y;
}

const CELL = .5;
const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
type Node = Point & { parent: Node | null; cost: number; remaining: number };

// A bounded local A* search, only on obstruction. Work in a continuous patch
// around the pet so crossing a world seam costs the same as any other step.
export function findDetour(world: Ground, from: Point, target: Point, height: number): Point[] {
  const goalX = from.x + wrappedAxisDelta(from.x, target.x, TORUS_SIZE_X);
  const goalZ = from.z + wrappedAxisDelta(from.z, target.z, TORUS_SIZE_Z);
  const start: Node = { x: from.x, y: from.y, z: from.z, parent: null, cost: 0,
    remaining: Math.hypot(goalX - from.x, goalZ - from.z) };
  const open = [start];
  const costs = new Map([[from.x + ',' + from.y + ',' + from.z, 0]]);
  let best = start;
  for (let budget = 128; budget && open.length; budget--) {
    let next = 0;
    for (let i = 1; i < open.length; i++) {
      if (open[i].cost + open[i].remaining < open[next].cost + open[next].remaining) next = i;
    }
    const node = open.splice(next, 1)[0];
    if (node.remaining < best.remaining) best = node;
    if (node.remaining <= 2 && node !== start) {
      const floor = walkFloor(world, node, goalX - node.x, goalZ - node.z, height);
      if (floor !== null && Math.abs(floor - target.y) < 1.1) {
        best = node;
        break;
      }
    }
    for (const [sx, sz] of DIRECTIONS) {
      const x = node.x + sx * CELL, z = node.z + sz * CELL;
      if (node.parent?.x === x && node.parent.z === z) continue;
      const y = walkFloor(world, node, sx * CELL, sz * CELL, height);
      if (y === null) continue;
      const cost = node.cost + CELL + Math.abs(y - node.y) * .3;
      const key = x + ',' + y + ',' + z;
      if ((costs.get(key) ?? Infinity) <= cost) continue;
      costs.set(key, cost);
      open.push({ x, y, z, parent: node, cost, remaining: Math.hypot(goalX - x, goalZ - z) });
    }
  }
  // Skip grid corners when a direct stride has the same footing. Recheck
  // each stride during the walk in case the terrain has since been edited.
  const path: Point[] = [];
  for (let n = best; n.parent; n = n.parent) {
    const end = path[0];
    if (end) {
      const dx = end.x - n.parent.x, dz = end.z - n.parent.z;
      const straight = (dx === 0 && n.x === end.x) || (dz === 0 && n.z === end.z);
      if (straight || (dx * dx + dz * dz <= 9 && walkFloor(world, n.parent, dx, dz, height) === end.y)) continue;
    }
    path.unshift({ x: n.x, y: n.y, z: n.z });
  }
  return path;
}
