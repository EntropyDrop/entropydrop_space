import { TORUS_SIZE_X, TORUS_SIZE_Z, wrapX, wrapZ } from '@entropydrop/space-engine/torus/TorusWorld.ts';
import { companionFloor, findDetour, walkFloor, type Ground, type Point } from './CompanionPath.ts';
import type { CompanionAir } from '../../../vendor/voxel-pet.js';
import { CompanionJump, fallTime } from './CompanionJump.ts';
import { wrappedAxisDelta } from './RemotePlayerMotion.ts';

export { companionFloor } from './CompanionPath.ts';

// Even the widest first-person spawn (2.86 m away) starts inside the waiting radius.
const FOLLOW_DISTANCE = 3.1;
const REST_DISTANCE = 1.4;
const RECALL_DISTANCE = 18;
const STUCK_SECONDS = 4;
const LAND_SECONDS = .16;
const deltaX = (a: Point, b: Point) => wrappedAxisDelta(a.x, b.x, TORUS_SIZE_X);
const deltaZ = (a: Point, b: Point) => wrappedAxisDelta(a.z, b.z, TORUS_SIZE_Z);
const gap = (a: Point, b: Point) => Math.hypot(deltaX(a, b), deltaZ(a, b));
type Pose = { grounded?: boolean; driving?: boolean; shoulder?: Point };
type Leap = { from: Point; yaw: number; blend: number; arc: CompanionJump; landing: Point | null };
type GroundJump = { from: Point; dx: number; dz: number; arc: CompanionJump };

function beside(player: Point, yaw: number, side: number, ahead: number): Point {
  return {
    x: wrapX(player.x + Math.cos(yaw) * side - Math.sin(yaw) * ahead),
    y: player.y,
    z: wrapZ(player.z - Math.sin(yaw) * side - Math.cos(yaw) * ahead),
  };
}

export class CompanionMotion {
  x = 0;
  y = 0;
  z = 0;
  yaw = 0;
  speed = 0;
  shoulderBlend = 0;
  air?: CompanionAir;
  private started = false;
  private following = false;
  private clock = 0;
  private probe = 0;
  private floor: number | null = null;
  private leap?: Leap;
  private jump?: GroundJump;
  private lookAhead = 0;
  private stuck = 0;
  private anchor?: Point;
  private recallRetry = 0;
  private route: Point[] = [];
  private routeGoal?: Point;
  private retry = 0;

  private face(target: number, amount: number) {
    const delta = target - this.yaw;
    this.yaw += Math.atan2(Math.sin(delta), Math.cos(delta)) * amount;
  }

  private place(player: Point, yaw: number, firstPerson: boolean, viewSlope: number,
    world: Ground, height: number, driving: boolean) {
    // Only spawning uses the view. Leave room for the tool on narrow screens.
    const ahead = firstPerson ? 2.45 : -.55;
    const side = firstPerson ? -Math.min(1.47, .72 * viewSlope * ahead) : 1.25;
    for (const flank of [side, -side]) {
      const p = beside(player, yaw, flank, ahead);
      this.floor = driving ? player.y + .48 : companionFloor(world, p.x, player.y, p.z, height);
      if (this.floor === null) continue;
      this.x = p.x;
      this.y = this.floor;
      this.z = p.z;
      this.yaw = Math.atan2(deltaX(this, player), deltaZ(this, player));
      this.started = true;
      return true;
    }
    return false;
  }

  private landingSpot(player: Point, yaw: number, world: Ground, height: number) {
    let fallback: Point | null = null;
    for (const [side, ahead] of [[-1.25, .2], [1.25, .2], [0, -1.25], [-.75, -.7], [.75, -.7], [0, 1.25]]) {
      const p = beside(player, yaw, side, ahead);
      const y = walkFloor(world, player, deltaX(player, p), deltaZ(player, p), height);
      if (y === null || Math.abs(y - player.y) > 1.05) continue;
      // Require support under the centre as well as clearance for the whole pet.
      if (companionFloor(world, p.x, y, p.z, height, 0, 0, .04) !== y) continue;
      p.y = y;
      if (Math.abs(y - player.y) < .25) return p;
      fallback ??= p;
    }
    return fallback;
  }

  private resetWalk() {
    this.speed = this.stuck = this.recallRetry = this.retry = this.lookAhead = 0;
    this.anchor = this.routeGoal = undefined;
    this.jump = this.air = undefined;
    this.route.length = 0;
    this.following = false;
  }

  private recover(dt: number, player: Point, yaw: number, world: Ground, height: number, grounded: boolean) {
    // Include the pauses between path searches. Moving sideways to get around a
    // wall counts as progress, while jitter at the same corner does not.
    if (!this.anchor || gap(this.anchor, this) > .6 || Math.abs(this.anchor.y - this.y) > .6) {
      this.anchor = { x: this.x, y: this.y, z: this.z };
      this.stuck = 0;
    }
    this.stuck += dt;
    if (!grounded || this.recallRetry > 0) return false;
    if (this.stuck < STUCK_SECONDS && Math.hypot(gap(this, player), this.y - player.y) <= RECALL_DISTANCE) return false;
    const spot = this.landingSpot(player, yaw, world, height);
    if (!spot) {
      this.recallRetry = .35;
      return false;
    }
    this.resetWalk();
    this.x = spot.x;
    this.y = this.floor = spot.y;
    this.z = spot.z;
    this.yaw = Math.atan2(deltaX(this, player), deltaZ(this, player));
    this.probe = .12;
    return true;
  }

  private ride(dt: number, player: Point, yaw: number, shoulder: Point, landing: Point | null) {
    const target = landing ?? shoulder;
    const angle = landing ? Math.atan2(deltaX(target, player), deltaZ(target, player)) : yaw + Math.PI;
    const jumpingOff = landing && !this.leap?.landing;
    const jumpingOn = !landing && (this.leap ? this.leap.landing !== null : this.shoulderBlend < 1);
    // A world teleport enters flight with the old terrain unloaded. Start
    // already seated there instead of animating a leap across the entire map.
    if (this.started && (jumpingOff || (jumpingOn && gap(this, shoulder) <= RECALL_DISTANCE))) {
      this.leap = { from: { x: this.x, y: this.y, z: this.z }, yaw: this.yaw, blend: this.shoulderBlend,
        arc: new CompanionJump(this.y, target.y, .14, gap(this, target) / 20), landing };
    }
    this.resetWalk();
    const leap = this.leap;
    if (leap) {
      const { arc } = leap;
      arc.advance(dt);
      this.air = arc.pose;
      const t = arc.progress;
      const u = t * t * (3 - 2 * t);
      this.x = wrapX(leap.from.x + deltaX(leap.from, target) * u);
      this.z = wrapZ(leap.from.z + deltaZ(leap.from, target) * u);
      this.y = arc.y + (target.y - arc.target) * u;
      this.yaw = leap.yaw;
      this.face(angle, u);
      this.shoulderBlend = leap.blend + ((landing ? 0 : 1) - leap.blend) * u;
      if (t >= 1) {
        this.leap = undefined;
        this.air = landing ? { phase: 'land', progress: 0 } : undefined;
        this.floor = landing?.y ?? null;
        this.shoulderBlend = landing ? 0 : 1;
      }
    } else {
      this.x = wrapX(shoulder.x);
      this.y = shoulder.y;
      this.z = wrapZ(shoulder.z);
      this.yaw = angle;
      this.shoulderBlend = 1;
    }
    this.started = true;
    return true;
  }

  update(dt: number, player: Point, yaw: number, flying: boolean, firstPerson: boolean,
    world: Ground, height: number, viewSlope = 1, pose: Pose = {}) {
    dt = Math.max(0, Math.min(dt, .1));
    this.clock += dt;
    this.probe -= dt;
    this.retry -= dt;
    this.recallRetry -= dt;
    this.lookAhead -= dt;
    // Stay seated through a fall after switching flight off. An ordinary jump
    // or entering a driver's seat never starts a shoulder ride.
    if (!pose.driving && (flying || this.shoulderBlend > 0 || this.leap)) {
      let landing = flying ? null : this.leap?.landing ?? null;
      if (!flying && !landing && pose.grounded !== false && this.probe <= 0) {
        landing = this.landingSpot(player, yaw, world, height);
        this.probe = .12;
      }
      const shoulder = pose.shoulder ?? { ...beside(player, yaw, -.46, 0), y: player.y + 1.16 };
      return this.ride(dt, player, yaw, shoulder, landing);
    }
    if (!this.started) return this.place(player, yaw, firstPerson, viewSlope, world, height, !!pose.driving);

    const distance = gap(this, player);
    if (pose.driving) {
      this.resetWalk();
      this.shoulderBlend = 0;
      this.leap = undefined;
      this.floor = null;
      this.probe = 0;
      const step = Math.min(Math.max(0, distance - REST_DISTANCE) * (1 - Math.exp(-6 * dt)), 30 * dt);
      if (step) {
        this.x = wrapX(this.x + deltaX(this, player) * step / distance);
        this.z = wrapZ(this.z + deltaZ(this, player) * step / distance);
      }
      this.y += (player.y + .48 + Math.sin(this.clock * 3.4) * .065 - this.y) * (1 - Math.exp(-13 * dt));
      this.face(Math.atan2(deltaX(this, player), deltaZ(this, player)), 1 - Math.exp(-9 * dt));
      return true;
    }

    if (this.air?.phase === 'land') {
      this.air.progress += dt / LAND_SECONDS;
      if (this.air.progress >= 1) this.air = undefined;
    }
    if (!this.jump && this.probe <= 0) {
      this.probe = .12;
      this.floor = companionFloor(world, this.x, this.floor ?? this.y, this.z, height);
    }
    const grounded = pose.grounded !== false;
    if (distance > FOLLOW_DISTANCE || (grounded && Math.abs(player.y - this.y) > 2.1)) this.following = true;
    if (this.following || this.floor === null) {
      if (this.recover(dt, player, yaw, world, height, grounded)) return true;
    } else {
      this.anchor = undefined;
    }
    if (this.jump) return this.advanceJump(dt, world, height);
    if (this.floor === null) {
      this.speed = 0;
      return false;
    }
    if (this.route.length && this.routeGoal && gap(this.routeGoal, player) > 4) this.route.length = 0;
    if (this.following && this.retry <= 0) this.walk(dt, player, world, height, distance, grounded);
    else this.speed = 0;

    const facing = this.route[0] ?? player;
    this.face(Math.atan2(deltaX(this, facing), deltaZ(this, facing)), 1 - Math.exp(-9 * dt));
    const dy = this.floor - this.y;
    if (!this.jump && Math.abs(dy) > .24) this.startJump(0, 0, this.floor);
    // Walking to the edge already consumed this frame's horizontal stride.
    if (this.jump) return this.advanceJump(dy < 0 ? 0 : dt, world, height);
    this.y += Math.max(-6 * dt, Math.min(6 * dt, dy));
    return true;
  }

  private startJump(dx: number, dz: number, y: number) {
    this.jump = { from: { x: this.x, y: this.y, z: this.z }, dx, dz,
      arc: new CompanionJump(this.y, y, y > this.y ? .13 : 0) };
    this.speed = 0;
  }

  private advanceJump(dt: number, world: Ground, height: number) {
    const { from, dx, dz, arc } = this.jump!;
    arc.advance(dt);
    this.air = arc.pose;
    this.y = arc.y;
    const t = arc.progress;
    if (dx || dz) {
      this.face(Math.atan2(dx, dz), 1 - Math.exp(-12 * dt));
      const x = wrapX(from.x + dx * t), z = wrapZ(from.z + dz * t);
      // Wait for the paws to clear the lip before crossing onto a high step.
      const floor = companionFloor(world, x, arc.target, z, height);
      if (floor !== null && this.y + .001 >= floor) {
        this.x = x;
        this.z = z;
      }
    }
    if (t >= 1) {
      this.jump = undefined;
      this.floor = companionFloor(world, this.x, arc.target, this.z, height);
      this.probe = .12;
      this.air = { phase: 'land', progress: 0 };
      if (this.route[0] && gap(this.route[0], this) < .001) this.route.shift();
    }
    return true;
  }

  private walk(dt: number, player: Point, world: Ground, height: number, distance: number, grounded: boolean) {
    const from = { x: this.x, y: this.floor!, z: this.z };
    const waypoint = this.route[0];
    const target = waypoint ?? player;
    const length = waypoint ? gap(this, target) : distance;
    const stop = !waypoint && distance <= REST_DISTANCE + .08;
    const maxStep = Math.min(12, this.speed + 18 * dt) * dt;
    const step = waypoint ? Math.min(length, maxStep)
      : Math.min(Math.max(0, distance - REST_DISTANCE) * (1 - Math.exp(-6 * dt)), maxStep);
    const fraction = stop ? 1 : length ? step / length : 0;
    const dx = deltaX(this, target) * fraction, dz = deltaZ(this, target) * fraction;
    // Check the final approach too, so a wall inside the rest radius doesn't
    // make the pet settle on the wrong side of it.
    const floor = walkFloor(world, from, dx, dz, height);
    if (floor === null || (stop && grounded && Math.abs(player.y - floor) > 1.05)) {
      this.speed = 0;
      this.route = findDetour(world, from, player, height);
      this.routeGoal = { ...player };
      if (!this.route.length) this.retry = .35;
    } else if (stop) {
      this.following = false;
      this.speed = 0;
    } else {
      // Look a short stride ahead for a ledge. Start the crouch before reaching
      // it, and keep the normal walking gait on shallow micro-voxel steps.
      const reach = Math.min(1, waypoint ? length : distance - REST_DISTANCE);
      if (step && (floor > this.y + .24 || this.lookAhead <= 0)) {
        this.lookAhead = .06;
        const ax = dx * reach / step, az = dz * reach / step;
        const top = companionFloor(world, wrapX(this.x + ax), from.y, wrapZ(this.z + az), height);
        if (top !== null && top > this.y + .24 && walkFloor(world, from, ax, az, height) === top) {
          this.startJump(ax, az, top);
          return;
        }
        if (floor > this.y + .24) {
          this.startJump(dx, dz, floor);
          return;
        }
      }
      this.x = wrapX(this.x + dx);
      this.z = wrapZ(this.z + dz);
      this.floor = floor;
      this.speed = dt ? step / dt : 0;
      if (waypoint && length - step < .001) this.route.shift();
      if (step && floor < this.y - .24) {
        // Carry horizontal momentum off the edge, only as far as the verified lower shelf.
        const drift = Math.max(0, Math.min(reach - step, this.speed * fallTime(this.y - floor)));
        const ax = dx * drift / step, az = dz * drift / step;
        if (walkFloor(world, { x: this.x, y: floor, z: this.z }, ax, az, height) === floor) {
          this.startJump(ax, az, floor);
        }
      }
    }
  }
}
