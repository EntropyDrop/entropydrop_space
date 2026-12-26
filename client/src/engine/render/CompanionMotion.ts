import { TORUS_SIZE_X, TORUS_SIZE_Z, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import type { World } from '@entropydrop/space-engine/voxel/World.ts';
import { wrappedAxisDelta } from './RemotePlayerMotion.ts';

type Point = { x: number; y: number; z: number };
type Ground = Pick<World, 'getStandardCollisionBoxesInAABB' | 'getMicroCollisionBoxesInAABB'
  | 'getTerrainDecorationCollisionBoxesInAABB'>;

// Read the same published terrain as the player. A pet is cosmetic and never
// contributes a collider, pushes a vehicle or writes into a shared world.
export function companionFloor(world: Ground, x: number, y: number, z: number, height: number) {
  const r = height * .31;
  const bounds = { minX: x - r, minY: y - 2.1, minZ: z - r,
    maxX: x + r, maxY: y + 1.05 + height, maxZ: z + r };
  const boxes = world.getStandardCollisionBoxesInAABB(bounds);
  boxes.push(...world.getMicroCollisionBoxesInAABB(bounds), ...world.getTerrainDecorationCollisionBoxesInAABB(bounds));
  let top = -Infinity;
  for (const b of boxes) {
    if (b.maxY <= y + 1.05 && b.maxY > top) top = b.maxY;
  }
  if (!Number.isFinite(top) || boxes.some(b => b.maxY > top && b.minY < top + height)) return null;
  return top;
}

export class CompanionMotion {
  x = 0;
  y = 0;
  z = 0;
  yaw = 0;
  speed = 0;
  private started = false;
  private side = 1;
  private clock = 0;
  private blocked = 0;
  private probe = 0;
  private floor: number | null = null;

  update(dt: number, player: Point, yaw: number, flying: boolean, firstPerson: boolean,
    world: Ground, height: number, viewSlope = 1) {
    dt = Math.max(0, Math.min(dt, .1));
    this.clock += dt;
    this.probe -= dt;
    // Stay left of the toolbar and tool in first person. On narrow displays
    // cap the offset at 72% of the camera's half-width at the target depth.
    const ahead = firstPerson ? 2.45 : -.55;
    const side = this.side * (firstPerson ? -Math.min(1.47, .72 * viewSlope * ahead) : 1.25);
    const targetX = player.x + Math.cos(yaw) * side - Math.sin(yaw) * ahead;
    const targetZ = player.z - Math.sin(yaw) * side - Math.cos(yaw) * ahead;
    const dx = wrappedAxisDelta(this.x, targetX, TORUS_SIZE_X);
    const dz = wrappedAxisDelta(this.z, targetZ, TORUS_SIZE_Z);
    const distance = Math.hypot(dx, dz);
    const snap = !this.started || distance > 10 || Math.abs(player.y - this.y) > 8 || this.blocked > .65;
    const step = snap ? 1 : distance < .08 ? 0 : Math.min(1 - Math.exp(-6 * dt), 12 * dt / distance);
    let x = wrapX(this.x + step * dx);
    let z = wrapZ(this.z + step * dz);
    const hovering = player.y + .48 + Math.sin(this.clock * 3.4) * .065;
    if (flying) {
      this.probe = 0;
      this.floor = null;
    } else if (snap || step || this.probe <= 0) {
      this.probe = .12;
      this.floor = companionFloor(world, x, player.y, z, height);
      if (snap && this.floor === null) {
        // A falling player can spend many frames with neither side grounded.
        // Keep the preferred side until the other one actually has footing.
        x = wrapX(targetX - 2 * Math.cos(yaw) * side);
        z = wrapZ(targetZ + 2 * Math.sin(yaw) * side);
        this.floor = companionFloor(world, x, player.y, z, height);
        if (this.floor !== null) this.side *= -1;
      }
      if (this.floor === null) {
        if (!snap && this.blocked === 0) this.side *= -1;
        this.blocked += dt;
        this.probe = 0;
        this.speed = 0;
        return this.started && !snap;
      }
    }
    const floor = this.floor ?? hovering;
    this.x = x;
    this.z = z;
    const eased = this.y + (floor - this.y) * (1 - Math.exp(-13 * dt));
    this.y = snap ? floor : flying ? eased : Math.max(floor, eased);
    this.started = true;
    this.blocked = 0;
    this.speed = snap || flying || !dt ? 0 : distance * step / dt;
    // The workshop models face local +Z. Look back at the owner while resting.
    const facing = this.speed > .4 ? Math.atan2(dx, dz)
      : Math.atan2(wrappedAxisDelta(x, player.x, TORUS_SIZE_X), wrappedAxisDelta(z, player.z, TORUS_SIZE_Z));
    const delta = facing - this.yaw;
    this.yaw += Math.atan2(Math.sin(delta), Math.cos(delta)) * (snap ? 1 : 1 - Math.exp(-9 * dt));
    return true;
  }
}
