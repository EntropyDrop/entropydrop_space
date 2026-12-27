import type { CompanionAir } from '../../../vendor/voxel-pet.js';

// Match player gravity without importing the player physics runtime.
export function fallTime(metres: number) {
  return Math.sqrt(2 * metres / 24);
}

// Calculate both halves from the apex so a tall drop takes longer than a
// short one and the paws meet the support exactly.
export class CompanionJump {
  private readonly start: number;
  private readonly windup: number;
  private readonly rise: number;
  private readonly fall: number;
  private readonly apex: number;
  private elapsed = 0;
  readonly target: number;
  y: number;
  progress = 0;
  pose: CompanionAir;

  constructor(y: number, target: number, clearance: number, minDuration = 0) {
    this.start = this.y = y;
    this.target = target;
    this.apex = Math.max(y, target) + clearance;
    this.windup = clearance ? .075 : 0;
    const up = fallTime(this.apex - y);
    const down = fallTime(this.apex - target);
    const scale = Math.max(1, minDuration / (up + down));
    this.rise = up * scale;
    this.fall = down * scale;
    this.pose = { phase: this.windup ? 'launch' : 'fall', progress: 0 };
  }

  advance(dt: number) {
    this.elapsed += dt;
    const time = this.elapsed - this.windup;
    if (time < 0) {
      this.pose = { phase: 'launch', progress: this.elapsed / this.windup };
      return;
    }
    this.progress = Math.min(1, time / (this.rise + this.fall));
    if (time < this.rise) {
      const progress = time / this.rise;
      this.pose = { phase: 'rise', progress };
      this.y = this.apex - (this.apex - this.start) * (1 - progress) ** 2;
    } else {
      const progress = this.fall ? Math.min(1, (time - this.rise) / this.fall) : 1;
      this.pose = { phase: 'fall', progress };
      this.y = this.apex - (this.apex - this.target) * progress ** 2;
    }
  }
}
